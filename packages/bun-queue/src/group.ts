import type { RedisClient } from 'bun'
import type { Job } from './job'
import type { Queue } from './queue'
import type { Group, GroupOptions, JobOptions } from './types'
import type { WorkerClaimGate } from './worker'
import { scriptLoader } from './commands'
import { createLogger } from './logger'
import { normalizeHash } from './utils'
import { Worker } from './worker'

/**
 * Pre-claim concurrency permit pool for QueueGroup: reserves permits BEFORE a worker
 * pops jobs into `active`, preventing false timeouts, cross-node starvation, and
 * non-cancellable shutdown waits.
 */
class GroupPermitPool implements WorkerClaimGate {
  private active = 0
  private readonly workers: Worker<any>[] = []

  constructor(private readonly max: number) {}

  registerWorker(worker: Worker<any>): void {
    this.workers.push(worker)
  }

  tryReserve(requested: number): number {
    const avail = Math.max(0, this.max - this.active)
    const granted = Math.min(avail, Math.max(0, requested))
    this.active += granted
    return granted
  }

  release(count = 1): void {
    this.active = Math.max(0, this.active - Math.max(0, count))
    for (const w of this.workers) {
      w.wake()
    }
  }
}

export class QueueGroup<T = any> {
  private readonly queues = new Map<string, Queue<T>>()
  private readonly groupQueues = new Map<string, Set<string>>()
  private readonly activeWorkers = new Map<string, Worker<T>[]>()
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
   * Process jobs across all queues in a group with a shared group-wide concurrency cap,
   * using dedicated Worker instances so stopping a group never destroys shared Queue clients.
   */
  async processGroup<R = any>(
    groupName: string,
    handler: (job: Job<T>, queueName: string) => Promise<R>,
  ): Promise<void> {
    if (this.activeWorkers.has(groupName)) {
      await this.closeGroup(groupName)
    }

    const group = await this.getGroup(groupName)
    if (!group) {
      throw new Error(`Group ${groupName} not found`)
    }

    const maxConcurrency = Math.max(1, group.maxConcurrency)
    const permitPool = new GroupPermitPool(maxConcurrency)
    const workers: Worker<T>[] = []

    // Each queue worker can burst up to maxConcurrency, bounded strictly by the shared pre-claim permit pool
    const perQueueConcurrency = maxConcurrency

    for (const queueName of group.queues) {
      const queue = this.queues.get(queueName)
      if (!queue) {
        this.logger.warn(`Queue ${queueName} in group ${groupName} is not registered locally`)
        continue
      }

      await queue.ensureReady()
      const worker = new Worker<T>(
        queue,
        perQueueConcurrency,
        async job => handler(job, queueName),
        { claimGate: permitPool },
      )
      permitPool.registerWorker(worker)
      worker.start()
      workers.push(worker)
    }

    this.activeWorkers.set(groupName, workers)
    this.logger.info(`Started processing group ${groupName} with shared maxConcurrency ${maxConcurrency}`)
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
   * Stop only this group's workers without closing shared member Queues or Redis clients.
   */
  async closeGroup(groupName: string): Promise<void> {
    const workers = this.activeWorkers.get(groupName)
    if (!workers) return
    this.activeWorkers.delete(groupName)

    await Promise.allSettled(workers.map(w => w.stop()))
    this.logger.info(`Closed workers for group ${groupName}`)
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
}
