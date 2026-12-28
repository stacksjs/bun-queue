import type { RedisClient } from 'bun'
import type { Job } from '../job'
import type { Queue } from '../queue'
import type { JobOptions } from '../types'
import type { BusBatch, BusBatchOptions } from './bus'
import { scriptLoader } from '../commands'
import { createLogger } from '../logger'
import { normalizeHash, toError } from '../utils'

const logger = createLogger('bus-batch')

/** A job of a batch as it is stored until it is its turn. */
export interface BatchJobSpec {
  connection: string
  queue: string
  data: Record<string, any>
  opts: JobOptions
}

/** What a job knows about its batch. */
interface BatchJobData {
  batchId?: string
  batchKey?: string
  /** The queue that keeps the batch, for jobs in a queue on another server. */
  batchHome?: { connection: string, queue: string }
}

export function batchKeyOf(keyPrefix: string, batchId: string): string {
  return `${keyPrefix}:bus-batch:${batchId}`
}

function batchesKey(keyPrefix: string): string {
  return `${keyPrefix}:bus-batches`
}

/** Set of jobs that are due, as `<batch id>:<index in queued jobs>`, until they are in their queue. */
function dueKey(keyPrefix: string): string {
  return `${keyPrefix}:bus-due`
}

/** Create the record of a batch. All jobs but the `first` ones have to wait for others to finish. */
export async function createBatchRecord(
  queue: Queue<any>,
  batchId: string,
  specs: BatchJobSpec[],
  first: number,
  options: BusBatchOptions,
  createdAt: Date,
): Promise<void> {
  const client = queue.redisClient
  const key = batchKeyOf(queue.keyPrefix, batchId)
  const totalJobs = specs.length
  const ttl = Math.ceil(options.ttlSeconds ?? 7 * 24 * 60 * 60)
  const fields: Record<string, string> = {
    id: batchId,
    name: options.name || batchId,
    status: totalJobs === 0 ? 'completed' : 'waiting',
    totalJobs: String(totalJobs),
    processedJobs: '0',
    failedJobs: '0',
    allowFailures: options.allowFailures ? '1' : '0',
    options: JSON.stringify(options),
    timestamp: String(createdAt.getTime()),
  }
  if (totalJobs === 0) fields.finishedAt = fields.timestamp
  if (options.allowedFailures !== undefined) fields.allowedFailures = String(options.allowedFailures)
  if (options.concurrency !== undefined) fields.concurrency = String(options.concurrency)

  await client.send('HSET', [key, ...Object.entries(fields).flat()])
  if (ttl > 0) await client.send('EXPIRE', [key, String(ttl)])
  const store = async (list: string, items: string[]): Promise<void> => {
    for (let i = 0; i < items.length; i += 200) {
      await client.send('RPUSH', [`${key}:${list}`, ...items.slice(i, i + 200)])
    }
    if (ttl > 0 && items.length > 0) await client.send('EXPIRE', [`${key}:${list}`, String(ttl)])
  }
  await store('jobs', specs.map(spec => JSON.stringify([spec.connection, spec.queue, spec.opts.jobId])))
  await store('pending-queue', specs.slice(first).map(spec => JSON.stringify(spec)))
  await client.send('SADD', [batchesKey(queue.keyPrefix), batchId])
}

/**
 * Count a finished or removed job in its batch, if it is part of one, and put the job in line
 * that may run next. Any process can do this, and only the first time counts.
 */
export async function recordBatchOutcome(job: Job<any>, failed: boolean): Promise<void> {
  const data = job.data as BatchJobData | null | undefined
  if (!data || typeof data !== 'object' || typeof data.batchKey !== 'string') return

  try {
    if (await recordOutcome(job.queue, job, data.batchKey, failed)) return
    if (!data.batchHome) return
    const { findRelatedQueue } = await import('../queue-manager')
    const home = findRelatedQueue(job.queue, data.batchHome.connection, data.batchHome.queue)
    if (home.redisClient !== job.queue.redisClient) await recordOutcome(home, job, data.batchKey, failed)
  }
  catch (err) {
    logger.error(`Could not count job ${job.id} in batch ${data.batchId}: ${toError(err).message}`)
  }
}

/** Returns false if the batch is not on the server of `home`. */
async function recordOutcome(home: Queue<any>, job: Job<any>, batchKey: string, failed: boolean): Promise<boolean> {
  const split = batchKey.lastIndexOf(':bus-batch:')
  const keyPrefix = batchKey.slice(0, split)
  const batchId = batchKey.slice(split + ':bus-batch:'.length)
  const [state, next, index] = await scriptLoader.execCommand(
    home.redisClient,
    'busBatchRecordOutcome',
    [batchKey, `${batchKey}:failed`, `${batchKey}:pending-queue`, `${batchKey}:recorded`, dueKey(keyPrefix)],
    [job.id, failed ? '1' : '0', String(Date.now()), batchId],
  ) as [number, string?, number?]
  if (Number(state) === -1) return false

  if (next) {
    await addDueJob(home.redisClient, keyPrefix, `${batchId}:${index}`, JSON.parse(next), job.queue).catch((err) => {
      logger.warn(`Could not add the next job of batch ${batchId}, trying again later: ${toError(err).message}`)
    })
  }
  return true
}

/** Safe to do twice, since the job has a fixed id. */
async function addDueJob(client: RedisClient, keyPrefix: string, due: string, spec: BatchJobSpec, near: Queue<any>): Promise<void> {
  // Imported late: queues are what a manager is made of
  const { findRelatedQueue } = await import('../queue-manager')
  await findRelatedQueue(near, spec.connection, spec.queue).add(spec.data, spec.opts)
  await client.send('SREM', [dueKey(keyPrefix), due])
}

/**
 * Add the jobs that were due when a process died or their queue could not take them.
 */
export async function addDueBatchJobs(queue: Queue<any>): Promise<void> {
  const client = queue.redisClient
  const due = await client.send('SMEMBERS', [dueKey(queue.keyPrefix)]) as string[] | null
  for (const entry of due ?? []) {
    const split = entry.lastIndexOf(':')
    const key = `${batchKeyOf(queue.keyPrefix, entry.slice(0, split))}:pending-queue`
    const index = entry.slice(split + 1)
    const [spec] = await client.send('LRANGE', [key, index, index]) as string[]
    // The list is gone once the batch finished or was cancelled
    if (spec) await addDueJob(client, queue.keyPrefix, entry, JSON.parse(spec), queue)
    else await client.send('SREM', [dueKey(queue.keyPrefix), entry])
  }
}

/** A batch as it was when it was last read. */
export class BatchRecord implements BusBatch {
  readonly id: string
  name?: string
  totalJobs = 0
  processedJobs = 0
  failedJobs = 0
  failedJobIds: string[] = []
  status = 'waiting'
  options: BusBatchOptions = {}
  createdAt: Date = new Date()
  cancelledAt?: Date
  finishedAt?: Date
  private readonly queue: Queue<any>
  private readonly key: string

  constructor(queue: Queue<any>, id: string) {
    this.queue = queue
    this.id = id
    this.key = batchKeyOf(queue.keyPrefix, id)
  }

  get total(): number {
    return this.totalJobs
  }

  get pendingJobs(): number {
    return Math.max(0, this.totalJobs - this.processedJobs)
  }

  /** Read the batch again. Returns false if it does not exist (any more). */
  async refresh(): Promise<boolean> {
    const client = this.queue.redisClient
    const hash = normalizeHash(await client.send('HGETALL', [this.key]))
    if (!hash) return false
    const failedIds = await client.send('SMEMBERS', [`${this.key}:failed`]) as string[] | null
    const date = (value: string | undefined): Date | undefined => value ? new Date(Number(value)) : undefined
    this.name = hash.name || undefined
    this.status = hash.status
    this.totalJobs = Number(hash.totalJobs) || 0
    this.processedJobs = Number(hash.processedJobs) || 0
    this.failedJobs = Number(hash.failedJobs) || 0
    this.failedJobIds = failedIds ?? []
    this.options = JSON.parse(hash.options || '{}')
    this.createdAt = date(hash.timestamp) ?? this.createdAt
    this.cancelledAt = date(hash.cancelledAt)
    this.finishedAt = date(hash.finishedAt)
    return true
  }

  progress(): number {
    return this.totalJobs === 0 ? 100 : Math.round((this.processedJobs / this.totalJobs) * 100)
  }

  finished(): boolean {
    return this.finishedAt !== undefined
  }

  cancelled(): boolean {
    return this.cancelledAt !== undefined
  }

  hasFailures(): boolean {
    return this.failedJobs > 0
  }

  async cancel(): Promise<void> {
    await scriptLoader.execCommand(
      this.queue.redisClient,
      'busBatchCancel',
      [this.key, `${this.key}:pending-queue`],
      [String(Date.now())],
    )
    await this.refresh()
  }

  async delete(): Promise<void> {
    const client = this.queue.redisClient
    await client.send('DEL', [this.key, ...['failed', 'jobs', 'pending-queue', 'recorded'].map(name => `${this.key}:${name}`)])
    await client.send('SREM', [batchesKey(this.queue.keyPrefix), this.id])
  }

  /** The jobs of the batch in order, except for those that are held back or were removed. */
  async getJobs(start = 0, end = -1): Promise<Job<any>[]> {
    const { findRelatedQueue } = await import('../queue-manager')
    const entries = await this.queue.redisClient.send('LRANGE', [`${this.key}:jobs`, String(start), String(end)]) as string[]
    const jobs: Job<any>[] = []
    for (let i = 0; i < entries.length; i += 50) {
      const chunk = await Promise.all(entries.slice(i, i + 50).map((entry) => {
        const [connection, name, id] = JSON.parse(entry) as [string, string, string]
        return findRelatedQueue(this.queue, connection, name).getJob(id)
      }))
      jobs.push(...chunk.filter(job => job !== null))
    }
    return jobs
  }

  /** Ids of the jobs that finished or were removed. */
  async getRecordedJobIds(): Promise<string[]> {
    return await this.queue.redisClient.send('SMEMBERS', [`${this.key}:recorded`]) ?? []
  }
}

/** Read a batch that was dispatched on this queue with `Bus.batch()`. */
export async function findBusBatch(queue: Queue<any>, batchId: string): Promise<BatchRecord | null> {
  await queue.ensureReady()
  const batch = new BatchRecord(queue, batchId)
  return await batch.refresh() ? batch : null
}

/** All batches that were dispatched on this queue with `Bus.batch()` and have not expired, newest first. */
export async function listBusBatches(queue: Queue<any>): Promise<BatchRecord[]> {
  await queue.ensureReady()
  const ids = await queue.redisClient.send('SMEMBERS', [batchesKey(queue.keyPrefix)]) as string[] | null
  const batches: BatchRecord[] = []
  const expired: string[] = []
  for (let i = 0; ids && i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50)
    const found = await Promise.all(chunk.map(id => findBusBatch(queue, id)))
    for (const [j, batch] of found.entries()) {
      if (batch) batches.push(batch)
      else expired.push(chunk[j])
    }
  }
  if (expired.length > 0) await queue.redisClient.send('SREM', [batchesKey(queue.keyPrefix), ...expired])
  return batches.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
}
