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
  private pollInFlight: Promise<void> | null = null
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

    if (this.pollInFlight) {
      await this.pollInFlight.catch(() => {})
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
      let run!: Promise<void>
      run = (async () => {
        try {
          await this.sendHeartbeat()
          if (!this.running) return
          await this.coordinateWork()
        }
        finally {
          if (this.pollInFlight === run) {
            this.pollInFlight = null
          }
        }
      })()
      this.pollInFlight = run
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
      // Re-add to instances set so a transient pause/TTL expiry never permanently evicts this node
      await this.redisClient.send('SADD', [this.getInstancesKey(), this.instanceId])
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
      const expiredIds: string[] = []

      // Fetch all instance info payloads in a single MGET round-trip
      const instanceKeys = instanceIds.map(id => this.getInstanceKey(id))
      const rawInfos = await this.redisClient.send('MGET', instanceKeys) as Array<string | null>

      for (let i = 0; i < instanceIds.length; i++) {
        const id = instanceIds[i]
        const infoJson = Array.isArray(rawInfos) ? rawInfos[i] : null
        if (!infoJson) {
          expiredIds.push(id)
          continue
        }

        try {
          const info = JSON.parse(infoJson) as InstanceInfo
          activeInstances.push(info)
          totalCapacity += Math.max(1, info.maxWorkers || 1)
        }
        catch {
          expiredIds.push(id)
        }
      }

      if (expiredIds.length > 0) {
        await this.redisClient.send('SREM', [instancesKey, ...expiredIds])
        await this.redisClient.send('DEL', expiredIds.map(id => this.getAssignmentKey(id)))
      }

      if (activeInstances.length === 0) return

      activeInstances.sort((a, b) => a.id.localeCompare(b.id))

      // Calculate target cluster workers from queue backlog using capacity-weighted jobsPerWorker
      let desiredTotalWorkers = activeInstances.length
      if (this.getPendingJobCount) {
        try {
          const pending = await this.getPendingJobCount()
          const weightedJobsPerWorker = activeInstances.reduce(
            (sum, inst) => sum + Math.max(1, inst.jobsPerWorker || this.jobsPerWorker) * Math.max(1, inst.maxWorkers || 1),
            0,
          ) / Math.max(1, totalCapacity)
          const needed = Math.ceil(pending / Math.max(1, weightedJobsPerWorker))
          desiredTotalWorkers = Math.max(activeInstances.length, needed)
        }
        catch {
          // Keep baseline of 1 per instance if queue count lookup fails
        }
      }

      desiredTotalWorkers = Math.min(totalCapacity, desiredTotalWorkers)
      const workerDistribution = this.calculateWorkerDistribution(activeInstances, desiredTotalWorkers)

      await Promise.all(activeInstances.map(async (instance) => {
        const cap = Math.max(1, instance.maxWorkers || 1)
        const assigned = Math.min(cap, Math.max(1, workerDistribution[instance.id] ?? 1))
        await this.redisClient.send('SET', [
          this.getAssignmentKey(instance.id),
          assigned.toString(),
          'PX',
          (this.pollInterval * 3).toString(),
        ])
        if (instance.id === this.instanceId) {
          this.workers = assigned
        }
      }))
    }
    catch (err) {
      this.logger.error(`Error coordinating work: ${toError(err).message}`)
    }
  }

  /**
   * Calculate fair proportional worker distribution using largest-remainder allocation
   * against the constant target budget (never skewing earlier nodes).
   */
  calculateWorkerDistribution(instances: InstanceInfo[], totalWorkers: number): Record<string, number> {
    const distribution: Record<string, number> = {}
    const target = Math.floor(totalWorkers)

    if (instances.length === 0 || target <= 0) {
      return distribution
    }

    const totalCapacity = instances.reduce((sum, inst) => sum + Math.max(1, inst.maxWorkers), 0)
    if (totalCapacity === 0) return distribution

    const budget = Math.min(target, totalCapacity)
    let assignedTotal = 0

    // First pass: exact proportional floor using constant `budget` (not shrinking remainder!)
    const remainders: Array<{ instance: InstanceInfo, remainder: number }> = []
    for (const instance of instances) {
      const cap = Math.max(1, instance.maxWorkers)
      const exact = (cap / totalCapacity) * budget
      const assigned = Math.min(cap, Math.floor(exact))
      distribution[instance.id] = assigned
      assignedTotal += assigned
      remainders.push({ instance, remainder: exact - assigned })
    }

    let remainingWorkers = budget - assignedTotal

    // Second pass: distribute leftover workers by largest fractional remainder (then available headroom)
    remainders.sort((a, b) => (b.remainder - a.remainder) || a.instance.id.localeCompare(b.instance.id))

    while (remainingWorkers > 0) {
      let madeProgress = false
      for (const entry of remainders) {
        if (remainingWorkers <= 0) break
        const cap = Math.max(1, entry.instance.maxWorkers)
        const current = distribution[entry.instance.id] || 0
        if (current < cap) {
          distribution[entry.instance.id] = current + 1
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

      const infos = await this.redisClient.send('MGET', instanceIds.map(id => this.getInstanceKey(id))) as Array<string | null>
      for (let i = 0; i < instanceIds.length; i++) {
        const infoJson = Array.isArray(infos) ? infos[i] : null
        if (!infoJson) continue
        try {
          stats[instanceIds[i]] = JSON.parse(infoJson) as InstanceInfo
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
