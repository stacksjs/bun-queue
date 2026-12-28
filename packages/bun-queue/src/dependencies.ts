import type { RedisClient } from 'bun'
import type { Job } from './job'
import type { Queue } from './queue'
import type { JobDependency, JobOptions } from './types'
import { scriptLoader } from './commands'
import { priorityArg } from './priority'
import { queueKeyPrefix } from './utils'

/** A job that is linked to another one, in whichever queue it is. */
export interface JobRef {
  id: string
  keyPrefix: string
}

/** What became of a job: still to finish (or not known), completed, or failed for good. */
type Outcome = { state: 'open' } | { state: 'completed' } | { state: 'failed', reason: string }

const OPEN: Outcome = { state: 'open' }
const COMPLETED: Outcome = { state: 'completed' }
const CHUNK_SIZE = 50

function jobKey({ keyPrefix, id }: JobRef): string {
  return `${keyPrefix}:job:${id}`
}

/** How a queue names a job in its sets: by id, with the queue if that is another one. */
function memberOf(ref: JobRef, keyPrefix: string): string {
  return ref.keyPrefix === keyPrefix ? ref.id : JSON.stringify([ref.keyPrefix, ref.id])
}

function parseMember(member: string, keyPrefix: string): JobRef {
  if (!member.startsWith('["')) return { keyPrefix, id: member }
  const [otherPrefix, id] = JSON.parse(member) as [string, string]
  return { keyPrefix: otherPrefix, id }
}

const shared = new WeakMap<RedisClient, WeakMap<RedisClient, boolean>>()

/** Whether two clients work on the same data, found out by writing with one and reading with the other. */
async function shareStorage(a: RedisClient, b: RedisClient): Promise<boolean> {
  if (a === b) return true
  const known = shared.get(a)?.get(b)
  if (known !== undefined) return known
  const key = `bun-queue:probe:${crypto.randomUUID()}`
  await b.send('SET', [key, '1', 'PX', '10000'])
  const same = await a.send('GET', [key]) === '1'
  await b.send('DEL', [key])
  if (!shared.has(a)) shared.set(a, new WeakMap())
  shared.get(a)!.set(b, same)
  return same
}

/**
 * Find the jobs named in `dependsOn`. Also returns the option in the form it is stored in.
 */
export async function resolveDependsOn(
  queue: Queue<any>,
  dependsOn: JobDependency | JobDependency[],
): Promise<{ refs: JobRef[], dependsOn: JobDependency[] }> {
  const found = new Map<string, { ref: JobRef, option: JobDependency }>()
  for (const dependency of Array.isArray(dependsOn) ? dependsOn : [dependsOn]) {
    let ref: JobRef
    let option: JobDependency
    if (typeof dependency === 'string') {
      ref = { id: dependency, keyPrefix: queue.keyPrefix }
      option = dependency
    }
    else if (typeof dependency.queue === 'string') {
      const prefix = dependency.prefix ?? queue.prefix
      const clusterHashTags = queue.keyPrefix !== `${queue.prefix}:${queue.name}`
      ref = { id: dependency.id, keyPrefix: queueKeyPrefix(dependency.queue, { prefix, clusterHashTags }) }
      option = { id: dependency.id, queue: dependency.queue, prefix }
    }
    else {
      const other = dependency.queue
      await other.ensureReady()
      if (!await shareStorage(queue.redisClient, other.redisClient)) {
        throw new Error(`A job in queue "${queue.name}" can't depend on job ${dependency.id} in queue "${other.name}": the queues are on different servers`)
      }
      ref = { id: dependency.id, keyPrefix: other.keyPrefix }
      option = { id: dependency.id, queue: other.name, prefix: other.prefix }
    }
    found.set(jobKey(ref), { ref, option: ref.keyPrefix === queue.keyPrefix ? ref.id : option })
  }
  const entries = [...found.values()]
  return { refs: entries.map(entry => entry.ref), dependsOn: entries.map(entry => entry.option) }
}

/** The members of the set of jobs that a job waits for. */
export function pendingMembers(queue: Queue<any>, refs: JobRef[]): string[] {
  return refs.map(ref => memberOf(ref, queue.keyPrefix))
}

/**
 * What became of a job. Jobs that were removed as they finished are remembered for a while, so
 * depending on one works however fast it was.
 */
async function getOutcome(client: RedisClient, ref: JobRef): Promise<Outcome> {
  const [id, finishedOn, failedReason] = await client.send('HMGET', [jobKey(ref), 'id', 'finishedOn', 'failedReason']) as Array<string | null>
  if (id) {
    if (!finishedOn) return OPEN
    return failedReason ? { state: 'failed', reason: failedReason } : COMPLETED
  }
  const [completedAt, failedAt] = await Promise.all(['c:', 'f:'].map(outcome =>
    client.send('ZSCORE', [`${ref.keyPrefix}:finished`, `${outcome}${ref.id}`]) as Promise<string | null>,
  ))
  if (completedAt === null && failedAt === null) return OPEN
  return Number(completedAt ?? 0) >= Number(failedAt ?? 0) ? COMPLETED : { state: 'failed', reason: 'unknown error' }
}

/**
 * Tell a waiting job what became of one of its dependencies, which may release it.
 */
async function applyOutcome(
  client: RedisClient,
  dependent: JobRef,
  dependency: JobRef,
  outcome: Outcome,
): Promise<'released' | 'resolved' | 'ignored'> {
  if (outcome.state === 'open') return 'ignored'
  const key = jobKey(dependent)
  const rawOpts = await client.send('HGET', [key, 'opts']) as string | null
  const opts: JobOptions = rawOpts ? JSON.parse(rawOpts) : {}
  const policy = opts.onDependencyFail ?? 'wait'
  if (outcome.state === 'failed' && policy === 'wait') return 'ignored'

  const group = (name: string): string => `${dependent.keyPrefix}:${name}`
  const remaining = Number(await scriptLoader.execCommand(
    client,
    'resolveDependency',
    [
      key,
      `${key}:pending-deps`,
      group('dependency-wait'),
      group('waiting'),
      group('delayed'),
      group('prioritized'),
      group('delayed-priorities'),
      group('priority-seq'),
    ],
    [
      dependent.id,
      memberOf(dependency, dependent.keyPrefix),
      outcome.state === 'failed' && policy === 'fail' ? `Dependency ${dependency.id} failed: ${outcome.reason}` : '',
      opts.delay && opts.delay > 0 ? String(Date.now() + opts.delay) : '0',
      opts.lifo ? '1' : '0',
      priorityArg(opts.priority),
    ],
  ))
  return remaining === 0 ? 'released' : 'resolved'
}

/**
 * Look up what became of a waiting job's dependencies. Returns whether that released the job.
 */
async function settle(client: RedisClient, dependent: JobRef, dependencies: JobRef[]): Promise<boolean> {
  const outcomes = await Promise.all(dependencies.map(ref => getOutcome(client, ref)))
  let released = false
  for (const [i, dependency] of dependencies.entries()) {
    const result = await applyOutcome(client, dependent, dependency, outcomes[i])
    if (result === 'ignored') continue
    await client.send('SREM', [`${jobKey(dependency)}:dependents`, memberOf(dependent, dependency.keyPrefix)])
    if (result === 'released') released = true
  }
  return released
}

/**
 * Have a new job, which already waits for its dependencies, told when they finish. Those that
 * finished before count at once. Returns whether the job is ready to run.
 */
export async function linkDependencies(queue: Queue<any>, jobId: string, refs: JobRef[]): Promise<boolean> {
  const client = queue.redisClient
  const dependent: JobRef = { id: jobId, keyPrefix: queue.keyPrefix }
  // Before looking at the dependencies: one that finishes in between then finds the new job
  await Promise.all(refs.map(ref => client.send('SADD', [`${jobKey(ref)}:dependents`, memberOf(dependent, ref.keyPrefix)])))
  return settle(client, dependent, refs)
}

/** Forget about a removed job in the jobs it depends on. */
export async function unlinkDependencies(queue: Queue<any>, jobId: string, refs: JobRef[]): Promise<void> {
  const dependent: JobRef = { id: jobId, keyPrefix: queue.keyPrefix }
  await Promise.all(refs.map(ref =>
    queue.redisClient.send('SREM', [`${jobKey(ref)}:dependents`, memberOf(dependent, ref.keyPrefix)]),
  ))
}

/**
 * Tell the jobs that wait for a job that it finished.
 */
export async function releaseDependents(job: Job<any>, failedReason?: string): Promise<void> {
  const { queue } = job
  const client = queue.redisClient
  const self: JobRef = { id: job.id, keyPrefix: queue.keyPrefix }
  const dependentsKey = `${jobKey(self)}:dependents`
  const members = await client.send('SMEMBERS', [dependentsKey]) as string[] | null
  if (!members?.length) return

  const outcome: Outcome = failedReason === undefined ? COMPLETED : { state: 'failed', reason: failedReason }
  let wake = false
  for (const member of members) {
    const dependent = parseMember(member, queue.keyPrefix)
    const result = await applyOutcome(client, dependent, self, outcome)
    if (result === 'ignored') continue
    await client.send('SREM', [dependentsKey, member])
    if (result === 'released' && dependent.keyPrefix === queue.keyPrefix) wake = true
  }
  if (wake) queue.wakeWorker()
}

/**
 * Release the jobs of a queue whose dependencies have finished without telling them, such as
 * when a process died right after finishing one.
 */
export async function reconcileDependencies(queue: Queue<any>): Promise<void> {
  const client = queue.redisClient
  const ids = await client.send('SMEMBERS', [queue.getKey('dependency-wait')]) as string[] | null
  let wake = false
  for (let i = 0; ids && i < ids.length; i += CHUNK_SIZE) {
    const released = await Promise.all(ids.slice(i, i + CHUNK_SIZE).map(async (id) => {
      const job = await queue.getJob(id)
      return job ? settle(client, { id, keyPrefix: queue.keyPrefix }, job.dependencyRefs) : false
    }))
    if (released.includes(true)) wake = true
  }
  if (wake) queue.wakeWorker()
}
