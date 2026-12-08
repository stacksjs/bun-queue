import type { RedisClient } from 'bun'
import type { Job } from './job'
import type { Queue } from './queue'
import type { Group, GroupOptions, JobOptions } from './types'
import { scriptLoader } from './commands'
import { createLogger } from './logger'
import { normalizeHash } from './utils'

class AsyncSemaphore {
  private active = 0
  private readonly waiters: Array<() => void> = []

  constructor(private readonly max: number) {}

  async acquire(): Promise<void> {
    if (this.active < this.max) {
      this.active += 1
      return
    }
    await new Promise<void>(resolve => this.waiters.push(resolve))
    this.active += 1
  }

  release(): void {
    this.active = Math.max(0, this.active - 1)
    const next = this.waiters.shift()
    if (next) next()
  }
}

export class QueueGroup<T = any> {
  private readonly queues = new Map<string, Queue<T>>()
  private readonly groupQueues = new Map<string, Set<string>>()
  private readonly activeGroups = new Map<string, Queue<T>[]>()
  private readonly redisClient: RedisClient
  private readonly prefix: string
  private readonly logger = createLogger('group')

  constructor(prefixOrClient: string | RedisClient, clientOrPrefix?: RedisClient | string) {
    if (typeof prefixOrClient === 'string') {
      this.prefix = prefixOrClient
      this.redisClient = clientOrPrefix as RedisClient
    }
    else {
      this.redisClient = prefixOrClient
      this.prefix = typeof clientOrPrefix === 'string' ? clientOrPrefix : 'queue'
    }
  }

  /**
   * Add a queue to a group (supporting multi-group membership without clobbering existing group metadata).
   */
  async addQueue(queue: Queue<T>, groupOptions: GroupOptions): Promise<void> {
    const { name: groupName, limit = 1000, maxConcurrency = 5 } = groupOptions
    const queueName = queue.name

    const existingSet = this.groupQueues.get(groupName)
    if (existingSet?.has(queueName)) {
      this.logger.warn(`Queue ${queueName} is already in group ${groupName}`)
      return
    }

    this.queues.set(queueName, queue)
    if (!this.groupQueues.has(groupName)) {
      this.groupQueues.set(groupName, new Set())
    }
    this.groupQueues.get(groupName)!.add(queueName)

    const groupKey = this.getGroupKey(groupName)
    const groupMetaKey = this.getGroupMetaKey(groupName)
    const isNewGroup = !(await this.redisClient.exists(groupMetaKey))

    await this.redisClient.send('SADD', [groupKey, queueName])
    await this.redisClient.send('SADD', [this.getGroupsSetKey(), groupName])

    if (isNewGroup || groupOptions.limit !== undefined || groupOptions.maxConcurrency !== undefined) {
      await this.redisClient.send('HSET', [
        groupMetaKey,
        'name',
        groupName,
        'limit',
        String(limit),
        'maxConcurrency',
        String(maxConcurrency),
      ])
    }

    if (isNewGroup) {
      queue.events.emitGroupCreated(groupName)
    }

    this.logger.debug(`Added queue ${queueName} to group ${groupName}`)
  }

  /**
   * Atomically remove a queue from one group or from all groups.
   */
  async removeQueue(queueName: string, groupName?: string): Promise<void> {
    const queue = this.queues.get(queueName)
    const targetGroups = groupName
      ? [groupName]
      : (await this.getAllGroups()).filter(g => g.queues.includes(queueName)).map(g => g.name)

    for (const gName of targetGroups) {
      const remaining = Number(await scriptLoader.execCommand(
        this.redisClient,
        'groupRemoveQueue',
        [this.getGroupKey(gName), this.getGroupMetaKey(gName), this.getGroupsSetKey()],
        [queueName, gName],
      ))

      this.groupQueues.get(gName)?.delete(queueName)
      if (remaining === 0) {
        this.groupQueues.delete(gName)
        this.activeGroups.delete(gName)
        queue?.events.emitGroupRemoved(gName)
      }
    }

    // Only delete from local queue registry if no groups still reference it
    let stillReferenced = false
    for (const set of this.groupQueues.values()) {
      if (set.has(queueName)) {
        stillReferenced = true
        break
      }
    }
    if (!stillReferenced) {
      this.queues.delete(queueName)
    }

    this.logger.debug(`Removed queue ${queueName} from ${groupName ? `group ${groupName}` : 'all groups'}`)
  }

  /**
   * Get all groups using the dedicated groups set (no blocking `KEYS` scan or colon-split fragility).
   */
  async getAllGroups(): Promise<Group[]> {
    const groupNames = await this.redisClient.send('SMEMBERS', [this.getGroupsSetKey()]) as string[]
    if (!groupNames || groupNames.length === 0) return []

    const groups = await Promise.all(groupNames.map(name => this.getGroup(name)))
    return groups.filter((g): g is Group => g !== null)
  }

  /**
   * Get a single group by name (handles both object and flat-array HGETALL replies).
   */
  async getGroup(groupName: string): Promise<Group | null> {
    const rawMeta = await this.redisClient.send('HGETALL', [this.getGroupMetaKey(groupName)])
    const meta = normalizeHash(rawMeta)
    if (!meta) return null

    const members = await this.redisClient.send('SMEMBERS', [this.getGroupKey(groupName)]) as string[]
    return {
      name: meta.name || groupName,
      limit: Number.parseInt(meta.limit || '1000', 10) || 1000,
      maxConcurrency: Number.parseInt(meta.maxConcurrency || '5', 10) || 5,
      queues: members || [],
    }
  }

  /**
   * Process jobs across all queues in a group with a shared group-wide concurrency cap.
   */
  async processGroup<R = any>(
    groupName: string,
    handler: (job: Job<T>, queueName: string) => Promise<R>,
  ): Promise<void> {
    if (this.activeGroups.has(groupName)) {
      await this.closeGroup(groupName)
    }

    const group = await this.getGroup(groupName)
    if (!group) {
      throw new Error(`Group ${groupName} not found`)
    }

    const semaphore = new AsyncSemaphore(Math.max(1, group.maxConcurrency))
    const startedQueues: Queue<T>[] = []

    for (const queueName of group.queues) {
      const queue = this.queues.get(queueName)
      if (!queue) {
        this.logger.warn(`Queue ${queueName} in group ${groupName} is not registered locally`)
        continue
      }

      queue.process(group.maxConcurrency, async (job) => {
        await semaphore.acquire()
        try {
          return await handler(job, queueName)
        }
        finally {
          semaphore.release()
        }
      })

      startedQueues.push(queue)
    }

    this.activeGroups.set(groupName, startedQueues)
    this.logger.info(`Started processing group ${groupName} with shared maxConcurrency ${group.maxConcurrency}`)
  }

  /**
   * Add a job to all local queues in a group while enforcing the group's pending-job limit.
   */
  async addJobToGroup(groupName: string, data: T, options?: JobOptions): Promise<Job<T>[]> {
    const group = await this.getGroup(groupName)
    if (!group) {
      throw new Error(`Group ${groupName} not found`)
    }

    const targetQueues = group.queues
      .map(name => this.queues.get(name))
      .filter((q): q is Queue<T> => q !== undefined)

    // Count only pending/in-flight jobs (waiting + active + delayed), NOT completed/failed history
    let pendingJobs = 0
    for (const queue of targetQueues) {
      const counts = await queue.getJobCounts()
      pendingJobs += counts.waiting + counts.active + counts.delayed
    }

    if (pendingJobs + targetQueues.length > group.limit) {
      throw new Error(`Group ${groupName} has reached its pending job limit of ${group.limit}`)
    }

    const jobs: Job<T>[] = []
    for (const queue of targetQueues) {
      const job = await queue.add(data, options)
      jobs.push(job)
    }

    return jobs
  }

  /**
   * Close all queues actively processing for a group.
   */
  async closeGroup(groupName: string): Promise<void> {
    const started = this.activeGroups.get(groupName)
    if (!started) return
    this.activeGroups.delete(groupName)

    await Promise.allSettled(started.map(q => q.close()))
    this.logger.info(`Closed workers for group ${groupName}`)
  }

  /**
   * Close all active groups and release tracked references.
   */
  async closeAll(): Promise<void> {
    const names = Array.from(this.activeGroups.keys())
    for (const groupName of names) {
      await this.closeGroup(groupName)
    }
  }

  private getGroupsSetKey(): string {
    return `${this.prefix}:groups`
  }

  private getGroupKey(groupName: string): string {
    return `${this.prefix}:group:${groupName}`
  }

  private getGroupMetaKey(groupName: string): string {
    return `${this.prefix}:group:${groupName}:meta`
  }
}
