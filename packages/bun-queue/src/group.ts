import type { RedisClient } from 'bun'
import type { Job } from './job'
import type { Queue } from './queue'
import type { Group, GroupOptions, JobOptions } from './types'
import { scriptLoader } from './commands'
import { createLogger } from './logger'
import { normalizeHash } from './utils'
import { Worker } from './worker'

export class QueueGroup<T = any> {
  private readonly queues = new Map<string, Queue<T>>()
  private readonly groupQueues = new Map<string, Set<string>>()
  private readonly activeWorkers = new Map<string, Worker<T>>()
  private readonly redisClient: RedisClient
  private readonly prefix: string
  private readonly clusterHashTags: boolean
  private readonly logger = createLogger('group')

  constructor(prefix: string, redisClient: RedisClient, options?: { clusterHashTags?: boolean })
  constructor(redisClient: RedisClient, prefix?: string, options?: { clusterHashTags?: boolean })
  constructor(
    prefixOrClient: string | RedisClient,
    clientOrPrefix?: RedisClient | string,
    options?: { clusterHashTags?: boolean },
  ) {
    if (typeof prefixOrClient === 'string') {
      if (!clientOrPrefix || typeof clientOrPrefix === 'string') {
        throw new Error('QueueGroup requires a RedisClient instance')
      }
      this.prefix = prefixOrClient
      this.redisClient = clientOrPrefix
    }
    else {
      this.redisClient = prefixOrClient
      this.prefix = typeof clientOrPrefix === 'string' ? clientOrPrefix : 'queue'
    }
    this.clusterHashTags = Boolean(options?.clusterHashTags)
  }

  /**
   * Add a queue to a group (supporting multi-group membership without clobbering existing group metadata).
   */
  async addQueue(queue: Queue<T>, groupOptions: GroupOptions): Promise<void> {
    const groupName = groupOptions.name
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
    this.activeWorkers.get(groupName)?.addQueue(queue)

    const groupKey = this.getGroupKey(groupName)
    const groupMetaKey = this.getGroupMetaKey(groupName)
    const isNewGroup = !(await this.redisClient.exists(groupMetaKey))

    await this.redisClient.send('SADD', [groupKey, queueName])
    await this.redisClient.send('SADD', [this.getGroupsSetKey(), groupName])

    if (isNewGroup) {
      await this.redisClient.send('HSET', [
        groupMetaKey,
        'name',
        groupName,
        'limit',
        String(groupOptions.limit ?? 1000),
        'maxConcurrency',
        String(groupOptions.maxConcurrency ?? 5),
      ])
    }
    else {
      // Only update fields explicitly provided so adding another queue never clobbers group settings
      const updates: string[] = []
      if (groupOptions.limit !== undefined) {
        updates.push('limit', String(groupOptions.limit))
      }
      if (groupOptions.maxConcurrency !== undefined) {
        updates.push('maxConcurrency', String(groupOptions.maxConcurrency))
      }
      if (updates.length > 0) {
        await this.redisClient.send('HSET', [groupMetaKey, ...updates])
      }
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
      if (queue) await this.activeWorkers.get(gName)?.removeQueue(queue)
      if (remaining === 0) {
        this.groupQueues.delete(gName)
        await this.closeGroup(gName)
        queue?.events.emitGroupRemoved(gName)
      }
    }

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
   * Get all groups using the dedicated groups set (no blocking `KEYS` scan).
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
   * Process the jobs of all queues of a group that were added to this instance. The queues take
   * turns, and this process runs at most `maxConcurrency` of their jobs at the same time.
   * Queues added to the group later join in.
   */
  async processGroup<R = any>(
    groupName: string,
    handler: (job: Job<T>, queueName: string) => Promise<R>,
  ): Promise<void> {
    await this.closeGroup(groupName)

    const group = await this.getGroup(groupName)
    if (!group) {
      throw new Error(`Group ${groupName} not found`)
    }

    const queues: Queue<T>[] = []
    for (const queueName of group.queues) {
      const queue = this.queues.get(queueName)
      if (queue) queues.push(queue)
      else this.logger.warn(`Queue ${queueName} in group ${groupName} is not registered locally`)
    }

    const worker = new Worker<T>(queues, Math.max(1, group.maxConcurrency), async job => handler(job, job.queue.name))
    this.activeWorkers.set(groupName, worker)
    worker.start()
    this.logger.info(`Started processing group ${groupName} with maxConcurrency ${worker.concurrency}`)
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

    const countsList = await Promise.all(targetQueues.map(q => q.getJobCounts()))
    let pendingJobs = 0
    for (const counts of countsList) {
      pendingJobs += counts.waiting + counts.active + counts.delayed + counts.blocked
    }

    if (pendingJobs + targetQueues.length > group.limit) {
      throw new Error(`Group ${groupName} has reached its pending job limit of ${group.limit}`)
    }

    return Promise.all(targetQueues.map(queue => queue.add(data, options)))
  }

  /**
   * Stop only this group's worker without closing shared member Queues or Redis clients.
   */
  async closeGroup(groupName: string): Promise<void> {
    const worker = this.activeWorkers.get(groupName)
    if (!worker) return
    this.activeWorkers.delete(groupName)
    await worker.stop()
    this.logger.info(`Closed worker of group ${groupName}`)
  }

  /**
   * Stop all active group workers and release tracked references.
   */
  async closeAll(): Promise<void> {
    const names = Array.from(this.activeWorkers.keys())
    for (const groupName of names) {
      await this.closeGroup(groupName)
    }
  }

  private getKeyBase(): string {
    return this.clusterHashTags ? `${this.prefix}:{groups}` : this.prefix
  }

  private getGroupsSetKey(): string {
    return `${this.getKeyBase()}:groups`
  }

  private getGroupKey(groupName: string): string {
    return `${this.getKeyBase()}:group:${groupName}`
  }

  private getGroupMetaKey(groupName: string): string {
    return `${this.getKeyBase()}:group:${groupName}:meta`
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.closeAll()
  }
}
