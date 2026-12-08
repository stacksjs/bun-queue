import type { RedisClient } from 'bun'
import { createLogger } from './logger'
import { generateId, toError } from './utils'

export interface WorkCoordinatorOptions {
  /**
   * Prefix for coordinator keys in Redis
   */
  keyPrefix?: string

  /**
   * Unique ID for this instance
   */
  instanceId?: string

  /**
   * Polling interval for checking work distribution in milliseconds (defaults to 5000ms)
   */
  pollInterval?: number

  /**
   * Target number of pending jobs per worker (defaults to 10)
   */
  jobsPerWorker?: number

  /**
   * Maximum number of workers per instance (defaults to 10)
   */
  maxWorkersPerInstance?: number

  /**
   * Optional predicate indicating whether this instance is the cluster leader.
   */
  isLeader?: () => boolean

  /**
   * Optional callback returning current pending job count for backlog-based scaling.
   */
  getPendingJobCount?: () => Promise<number>
}

export interface InstanceInfo {
  id: string
  workersAssigned: number
  maxWorkers: number
  lastHeartbeat: number
  jobsPerWorker: number
}

/**
 * Coordinates worker concurrency across horizontally scaled instances.
 */
export class WorkCoordinator {
  private readonly redisClient: RedisClient
  private readonly keyPrefix: string
  private readonly instanceId: string
  private readonly pollInterval: number
  private readonly jobsPerWorker: number
  private readonly maxWorkersPerInstance: number
  private readonly isLeaderCheck?: () => boolean
  private readonly getPendingJobCount?: () => Promise<number>
  private readonly logger = createLogger('coordinator')

  private pollTimer: ReturnType<typeof setInterval> | null = null
  private pollInFlight = false
  private running = false
  private workers = 1

  constructor(redisClient: RedisClient, options: WorkCoordinatorOptions = {}) {
    this.redisClient = redisClient
    this.keyPrefix = options.keyPrefix || 'bun-queue:coordinator'
    this.instanceId = options.instanceId || generateId()
    this.pollInterval = Math.max(100, Math.floor(options.pollInterval ?? 5000))
    this.jobsPerWorker = Math.max(1, Math.floor(options.jobsPerWorker ?? 10))
    this.maxWorkersPerInstance = Math.max(1, Math.floor(options.maxWorkersPerInstance ?? 10))
    this.isLeaderCheck = options.isLeader
    this.getPendingJobCount = options.getPendingJobCount

    this.logger.debug(`Work coordinator initialized for instance ${this.instanceId}`)
  }

  async start(): Promise<void> {
    if (this.running) return
    this.running = true
    this.logger.info(`Starting work coordinator for instance ${this.instanceId}`)

    await this.registerInstance()
    if (!this.running) {
      await this.unregisterInstance()
      return
    }

    await this.coordinateWork()
    if (this.running) {
      this.startPolling()
    }
  }

  async stop(): Promise<void> {
    this.running = false
    this.logger.info(`Stopping work coordinator for instance ${this.instanceId}`)

    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }

    await this.unregisterInstance()
  }

  getWorkerCount(): number {
    return Math.max(1, this.workers)
  }

  private async registerInstance(): Promise<void> {
    try {
      const instancesKey = this.getInstancesKey()
      const instanceKey = this.getInstanceKey(this.instanceId)

      const info: InstanceInfo = {
        id: this.instanceId,
        workersAssigned: this.workers,
        maxWorkers: this.maxWorkersPerInstance,
        lastHeartbeat: Date.now(),
        jobsPerWorker: this.jobsPerWorker,
      }

      await this.redisClient.send('SADD', [instancesKey, this.instanceId])
      await this.redisClient.send('SET', [
        instanceKey,
        JSON.stringify(info),
        'PX',
        (this.pollInterval * 3).toString(),
      ])

      this.logger.debug(`Registered instance ${this.instanceId} with coordinator`)
    }
    catch (err) {
      this.logger.error(`Error registering instance: ${toError(err).message}`)
    }
  }

  private async unregisterInstance(): Promise<void> {
    try {
      await this.redisClient.send('SREM', [this.getInstancesKey(), this.instanceId])
      await this.redisClient.send('DEL', [
        this.getInstanceKey(this.instanceId),
        this.getAssignmentKey(this.instanceId),
      ])
      this.logger.debug(`Unregistered instance ${this.instanceId} from coordinator`)
    }
    catch (err) {
      this.logger.error(`Error unregistering instance: ${toError(err).message}`)
    }
  }

  private startPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }

    this.pollTimer = setInterval(() => {
      if (!this.running || this.pollInFlight) return
      this.pollInFlight = true
      void (async () => {
        try {
          await this.sendHeartbeat()
          if (!this.running) return
          await this.coordinateWork()
        }
        finally {
          this.pollInFlight = false
        }
      })()
    }, this.pollInterval)

    if (typeof this.pollTimer.unref === 'function') {
      this.pollTimer.unref()
    }
  }

  private async sendHeartbeat(): Promise<void> {
    if (!this.running) return
    try {
      // Read leader-assigned worker count if available
      const assignedRaw = await this.redisClient.get(this.getAssignmentKey(this.instanceId))
      if (assignedRaw !== null) {
        const parsed = Number.parseInt(assignedRaw, 10)
        if (Number.isFinite(parsed) && parsed >= 1) {
          this.workers = Math.min(parsed, this.maxWorkersPerInstance)
        }
      }

      const info: InstanceInfo = {
        id: this.instanceId,
        workersAssigned: this.workers,
        maxWorkers: this.maxWorkersPerInstance,
        lastHeartbeat: Date.now(),
        jobsPerWorker: this.jobsPerWorker,
      }

      if (!this.running) return
      await this.redisClient.send('SET', [
        this.getInstanceKey(this.instanceId),
        JSON.stringify(info),
        'PX',
        (this.pollInterval * 3).toString(),
      ])
    }
    catch (err) {
      this.logger.error(`Error sending coordinator heartbeat: ${toError(err).message}`)
    }
  }

  /**
   * Leader-only work coordination: prune expired instances, compute target worker
   * count from queue backlog, and write per-instance assignments.
   */
  async coordinateWork(): Promise<void> {
    if (!this.running) return
    if (this.isLeaderCheck && !this.isLeaderCheck()) {
      return
    }

    try {
      const instancesKey = this.getInstancesKey()
      const instanceIds = await this.redisClient.send('SMEMBERS', [instancesKey]) as string[]
      if (!instanceIds || instanceIds.length === 0) {
        return
      }

      const activeInstances: InstanceInfo[] = []
      let totalCapacity = 0

      for (const id of instanceIds) {
        const infoJson = await this.redisClient.get(this.getInstanceKey(id))
        if (!infoJson) {
          // Prune expired dead instance IDs from the set so it never leaks
          await this.redisClient.send('SREM', [instancesKey, id])
          await this.redisClient.send('DEL', [this.getAssignmentKey(id)])
          continue
        }

        try {
          const info = JSON.parse(infoJson) as InstanceInfo
          activeInstances.push(info)
          totalCapacity += Math.max(1, info.maxWorkers || 1)
        }
        catch {
          await this.redisClient.send('SREM', [instancesKey, id])
        }
      }

      if (activeInstances.length === 0) return

      // Sort deterministically so distribution is reproducible
      activeInstances.sort((a, b) => a.id.localeCompare(b.id))

      // Calculate target cluster workers from queue backlog (minimum 1 worker per active instance)
      let desiredTotalWorkers = activeInstances.length
      if (this.getPendingJobCount) {
        try {
          const pending = await this.getPendingJobCount()
          const needed = Math.ceil(pending / this.jobsPerWorker)
          desiredTotalWorkers = Math.max(activeInstances.length, needed)
        }
        catch {
          // Keep baseline of 1 per instance if queue count lookup fails
        }
      }

      desiredTotalWorkers = Math.min(totalCapacity, desiredTotalWorkers)
      const workerDistribution = this.calculateWorkerDistribution(activeInstances, desiredTotalWorkers)

      for (const instance of activeInstances) {
        const assigned = Math.max(1, workerDistribution[instance.id] ?? 1)
        await this.redisClient.send('SET', [
          this.getAssignmentKey(instance.id),
          assigned.toString(),
          'PX',
          (this.pollInterval * 3).toString(),
        ])
        if (instance.id === this.instanceId) {
          this.workers = assigned
        }
      }
    }
    catch (err) {
      this.logger.error(`Error coordinating work: ${toError(err).message}`)
    }
  }

  /**
   * Calculate proportional worker distribution across active instances with loop safety.
   */
  calculateWorkerDistribution(instances: InstanceInfo[], totalWorkers: number): Record<string, number> {
    const distribution: Record<string, number> = {}
    const target = Math.floor(totalWorkers)

    if (instances.length === 0 || target <= 0) {
      return distribution
    }

    const totalCapacity = instances.reduce((sum, inst) => sum + Math.max(1, inst.maxWorkers), 0)
    if (totalCapacity === 0) return distribution

    let remainingWorkers = Math.min(target, totalCapacity)

    // First pass: proportional allocation
    for (const instance of instances) {
      const cap = Math.max(1, instance.maxWorkers)
      const share = Math.floor((cap / totalCapacity) * remainingWorkers)
      const assigned = Math.min(cap, share)
      distribution[instance.id] = assigned
      remainingWorkers -= assigned
    }

    // Second pass: assign remaining workers to instances with available headroom
    while (remainingWorkers > 0) {
      let madeProgress = false
      const instancesByRoom = [...instances].sort(
        (a, b) => (b.maxWorkers - (distribution[b.id] || 0)) - (a.maxWorkers - (distribution[a.id] || 0)),
      )

      for (const instance of instancesByRoom) {
        if (remainingWorkers <= 0) break
        const current = distribution[instance.id] || 0
        if (current < instance.maxWorkers) {
          distribution[instance.id] = current + 1
          remainingWorkers -= 1
          madeProgress = true
        }
      }

      if (!madeProgress) break
    }

    return distribution
  }

  async getInstanceStatistics(): Promise<Record<string, InstanceInfo>> {
    const stats: Record<string, InstanceInfo> = {}
    try {
      const instanceIds = await this.redisClient.send('SMEMBERS', [this.getInstancesKey()]) as string[]
      if (!instanceIds || instanceIds.length === 0) return stats

      for (const id of instanceIds) {
        const infoJson = await this.redisClient.get(this.getInstanceKey(id))
        if (!infoJson) continue
        try {
          stats[id] = JSON.parse(infoJson) as InstanceInfo
        }
        catch {
          // Ignore malformed entry
        }
      }
    }
    catch (err) {
      this.logger.error(`Error getting instance statistics: ${toError(err).message}`)
    }
    return stats
  }

  private getInstancesKey(): string {
    return `${this.keyPrefix}:instances`
  }

  private getInstanceKey(instanceId: string): string {
    return `${this.keyPrefix}:instance:${instanceId}`
  }

  private getAssignmentKey(instanceId: string): string {
    return `${this.keyPrefix}:assignment:${instanceId}`
  }
}
