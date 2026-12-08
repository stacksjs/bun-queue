import type { RedisClient } from 'bun'
import { scriptLoader } from './commands'
import { createLogger } from './logger'
import { generateId, toError } from './utils'

export interface LeaderElectionOptions {
  /**
   * Heartbeat interval in milliseconds (defaults to 5000ms)
   */
  heartbeatInterval?: number

  /**
   * Time after which a leader is considered dead if no heartbeat is received (defaults to 15000ms)
   */
  leaderTimeout?: number

  /**
   * Prefix for leader election keys in Redis
   */
  keyPrefix?: string

  /**
   * Unique identifier for this instance (defaults to a generated UUID)
   */
  instanceId?: string

  /**
   * Callback executed when this instance becomes the leader
   */
  onBecomeLeader?: () => void

  /**
   * Callback executed when this instance loses leadership
   */
  onLeadershipLost?: () => void

  /**
   * Callback executed when the leader changes
   */
  onLeaderChanged?: (leaderId: string) => void
}

/**
 * Leader election backed by Redis TTL and atomic Lua CAS scripts.
 *
 * Uses `|` as a field delimiter (`<instanceId>|<term>|<timestamp>`) and relies
 * on Redis's single authoritative TTL clock to avoid cross-node clock-skew bugs
 * and split-brain overwrites.
 */
export class LeaderElection {
  private readonly redisClient: RedisClient
  private readonly keyPrefix: string
  private readonly instanceId: string
  private readonly heartbeatInterval: number
  private readonly leaderTimeout: number
  private readonly logger = createLogger('leader')

  private isLeader = false
  private currentTerm = 0
  private running = false
  private currentLeaderId: string | null = null
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private watchdogTimer: ReturnType<typeof setInterval> | null = null
  private heartbeatInFlight = false
  private watchdogInFlight = false

  private readonly onBecomeLeader?: () => void
  private readonly onLeadershipLost?: () => void
  private readonly onLeaderChanged?: (leaderId: string) => void

  constructor(redisClient: RedisClient, options: LeaderElectionOptions = {}) {
    this.redisClient = redisClient
    this.keyPrefix = options.keyPrefix || 'bun-queue:leader'
    this.instanceId = options.instanceId || generateId()
    if (this.instanceId.includes('|')) {
      throw new Error('LeaderElection instanceId must not contain "|"')
    }

    this.heartbeatInterval = Math.max(50, options.heartbeatInterval ?? 5000)
    this.leaderTimeout = Math.max(150, options.leaderTimeout ?? 15000)
    this.onBecomeLeader = options.onBecomeLeader
    this.onLeadershipLost = options.onLeadershipLost
    this.onLeaderChanged = options.onLeaderChanged

    this.logger.debug(`Leader election initialized for instance ${this.instanceId}`)
  }

  getInstanceId(): string {
    return this.instanceId
  }

  isCurrentLeader(): boolean {
    return this.isLeader
  }

  getCurrentTerm(): number {
    return this.currentTerm
  }

  async start(): Promise<void> {
    if (this.running) return
    this.running = true
    this.logger.info(`Starting leader election for instance ${this.instanceId}`)

    await this.electLeader()
    if (this.running) {
      this.startWatchdog()
    }
  }

  async stop(): Promise<void> {
    this.running = false
    this.logger.info(`Stopping leader election for instance ${this.instanceId}`)

    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }

    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer)
      this.watchdogTimer = null
    }

    if (this.isLeader) {
      await this.stepDown()
    }
  }

  /**
   * Read the current leader ID from Redis (authoritative via Redis key TTL).
   */
  async getCurrentLeader(): Promise<string | null> {
    try {
      const leaderKey = this.getLeaderKey()
      const leaderInfo = await this.redisClient.get(leaderKey)
      if (!leaderInfo) {
        return null
      }
      const sep = leaderInfo.indexOf('|')
      return sep === -1 ? leaderInfo : leaderInfo.slice(0, sep)
    }
    catch (err) {
      this.logger.error(`Error getting current leader: ${toError(err).message}`)
      return null
    }
  }

  /**
   * Attempt to win leadership via atomic `SET NX PX` (single-pass, no mutual recursion).
   */
  private async electLeader(): Promise<boolean> {
    if (!this.running) return false

    try {
      const leaderKey = this.getLeaderKey()
      const existingLeader = await this.getCurrentLeader()

      if (existingLeader === this.instanceId) {
        if (!this.isLeader) {
          this.becomeLeader()
        }
        return true
      }

      if (existingLeader) {
        this.recordLeaderChange(existingLeader)
        return false
      }

      const term = Number(await this.redisClient.send('INCR', [this.getTermKey()]))
      const value = this.formatLeaderValue(term)

      const acquired = await this.redisClient.send('SET', [
        leaderKey,
        value,
        'NX',
        'PX',
        this.leaderTimeout.toString(),
      ])

      if (!this.running) {
        if (acquired === 'OK') {
          await this.releaseKeyAtomic()
        }
        return false
      }

      if (acquired === 'OK') {
        this.currentTerm = term
        this.becomeLeader()
        return true
      }

      // Another node won the race — simply record who won (no recursive retry)
      const winner = await this.getCurrentLeader()
      if (winner) {
        this.recordLeaderChange(winner)
      }
      return false
    }
    catch (err) {
      this.logger.error(`Error during leader election: ${toError(err).message}`)
      return false
    }
  }

  private recordLeaderChange(leaderId: string): void {
    if (this.currentLeaderId !== leaderId) {
      this.currentLeaderId = leaderId
      if (this.onLeaderChanged) {
        try {
          this.onLeaderChanged(leaderId)
        }
        catch (err) {
          this.logger.error(`Error in onLeaderChanged callback: ${toError(err).message}`)
        }
      }
    }
  }

  private becomeLeader(): void {
    if (!this.running || this.isLeader) return

    this.isLeader = true
    this.currentLeaderId = this.instanceId
    this.logger.info(`Instance ${this.instanceId} became the leader (term ${this.currentTerm})`)

    // Start heartbeat BEFORE invoking user callback so an exception in the callback
    // cannot leave leadership without a heartbeat
    this.startHeartbeat()

    if (this.onBecomeLeader) {
      try {
        this.onBecomeLeader()
      }
      catch (err) {
        this.logger.error(`Error in onBecomeLeader callback: ${toError(err).message}`)
      }
    }
  }

  private loseLeadership(): void {
    if (!this.isLeader) return

    this.isLeader = false
    this.logger.info(`Instance ${this.instanceId} lost leadership`)

    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }

    if (this.onLeadershipLost) {
      try {
        this.onLeadershipLost()
      }
      catch (err) {
        this.logger.error(`Error in onLeadershipLost callback: ${toError(err).message}`)
      }
    }
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }

    // Ensure heartbeat runs strictly faster than leaderTimeout (<= leaderTimeout / 3)
    const interval = Math.max(50, Math.min(Math.floor(this.heartbeatInterval / 3), Math.floor(this.leaderTimeout / 3)))

    this.heartbeatTimer = setInterval(() => {
      if (!this.running || !this.isLeader || this.heartbeatInFlight) return
      this.heartbeatInFlight = true
      void this.sendHeartbeat().finally(() => {
        this.heartbeatInFlight = false
      })
    }, interval)

    if (typeof this.heartbeatTimer.unref === 'function') {
      this.heartbeatTimer.unref()
    }
  }

  private async sendHeartbeat(): Promise<void> {
    try {
      const renewed = await scriptLoader.execCommand(
        this.redisClient,
        'leaderHeartbeat',
        [this.getLeaderKey()],
        [
          `${this.instanceId}|`,
          this.formatLeaderValue(this.currentTerm),
          this.leaderTimeout.toString(),
        ],
      )

      if (Number(renewed) !== 1) {
        this.logger.warn(`Instance ${this.instanceId} failed CAS leader heartbeat — stepping down`)
        this.loseLeadership()
      }
    }
    catch (err) {
      this.logger.error(`Error sending leader heartbeat: ${toError(err).message}`)
    }
  }

  private startWatchdog(): void {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer)
      this.watchdogTimer = null
    }

    this.watchdogTimer = setInterval(() => {
      if (!this.running || this.watchdogInFlight) return
      this.watchdogInFlight = true
      void this.checkLeadership().finally(() => {
        this.watchdogInFlight = false
      })
    }, this.heartbeatInterval)

    if (typeof this.watchdogTimer.unref === 'function') {
      this.watchdogTimer.unref()
    }
  }

  private async checkLeadership(): Promise<void> {
    try {
      const currentLeader = await this.getCurrentLeader()

      if (!currentLeader) {
        if (this.isLeader) {
          this.loseLeadership()
        }
        await this.electLeader()
        return
      }

      if (currentLeader === this.instanceId) {
        if (!this.isLeader) {
          this.becomeLeader()
        }
        return
      }

      if (this.isLeader) {
        this.loseLeadership()
      }
      this.recordLeaderChange(currentLeader)
    }
    catch (err) {
      this.logger.error(`Error checking leadership: ${toError(err).message}`)
    }
  }

  private async releaseKeyAtomic(): Promise<void> {
    await scriptLoader.execCommand(
      this.redisClient,
      'leaderStepDown',
      [this.getLeaderKey()],
      [`${this.instanceId}|`],
    )
  }

  async stepDown(): Promise<void> {
    if (!this.isLeader) return

    try {
      await this.releaseKeyAtomic()
      this.logger.info(`Instance ${this.instanceId} stepped down from leadership`)
    }
    catch (err) {
      this.logger.error(`Error stepping down from leadership: ${toError(err).message}`)
    }
    finally {
      this.loseLeadership()
    }
  }

  private formatLeaderValue(term: number): string {
    return `${this.instanceId}|${term}|${Date.now()}`
  }

  private getLeaderKey(): string {
    return `${this.keyPrefix}:current`
  }

  private getTermKey(): string {
    return `${this.keyPrefix}:term`
  }
}
