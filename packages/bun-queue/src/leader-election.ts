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
  onBecomeLeader?: () => void | Promise<void>

  /**
   * Callback executed when this instance loses leadership
   */
  onLeadershipLost?: () => void | Promise<void>

  /**
   * Callback executed when the leader changes
   */
  onLeaderChanged?: (leaderId: string) => void | Promise<void>
}

interface ParsedLeaderValue {
  instanceId: string
  term: number
}

function parseLeaderValue(raw: string | null): ParsedLeaderValue | null {
  if (!raw) return null
  const parts = raw.split('|')
  const instanceId = parts[0]
  if (!instanceId) return null
  const term = parts.length >= 2 ? (Number.parseInt(parts[1], 10) || 0) : 0
  return { instanceId, term }
}

/**
 * Leader election backed by Redis TTL and atomic Lua CAS scripts.
 *
 * Uses `|` as a field delimiter (`<instanceId>|<term>|<timestamp>`), relies on
 * Redis's single authoritative TTL clock, tracks last successful heartbeat to
 * prevent split-brain during network partitions, and preserves monotonic terms.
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
  private lastSuccessfulHeartbeatAt = 0
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private watchdogTimer: ReturnType<typeof setInterval> | null = null
  private heartbeatInFlight: Promise<void> | null = null
  private watchdogInFlight: Promise<void> | null = null

  private readonly onBecomeLeader?: () => void | Promise<void>
  private readonly onLeadershipLost?: () => void | Promise<void>
  private readonly onLeaderChanged?: (leaderId: string) => void | Promise<void>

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
    if (!this.isLeader) return false
    // Guard against local lease expiry during GC pauses or network partitions
    if (this.lastSuccessfulHeartbeatAt > 0 && Date.now() - this.lastSuccessfulHeartbeatAt >= this.leaderTimeout) {
      return false
    }
    return true
  }

  getCurrentTerm(): number {
    return this.currentTerm
  }

  /**
   * Return the monotonic fencing token (term) while this instance actively holds
   * a fresh leadership lease, or `0` when not leader.
   */
  getFencingToken(): number {
    return this.isCurrentLeader() ? this.currentTerm : 0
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

    if (this.heartbeatInFlight) {
      await this.heartbeatInFlight.catch(() => {})
    }
    if (this.watchdogInFlight) {
      await this.watchdogInFlight.catch(() => {})
    }

    if (this.isLeader) {
      await this.stepDown()
    }
  }

  /**
   * Read the current leader ID from Redis (authoritative via Redis key TTL).
   */
  async getCurrentLeader(): Promise<string | null> {
    const parsed = await this.getCurrentLeaderEntry()
    return parsed?.instanceId ?? null
  }

  private async getCurrentLeaderEntry(): Promise<ParsedLeaderValue | null> {
    try {
      const leaderKey = this.getLeaderKey()
      const leaderInfo = await this.redisClient.get(leaderKey)
      return parseLeaderValue(leaderInfo)
    }
    catch (err) {
      this.logger.error(`Error getting current leader: ${toError(err).message}`)
      return null
    }
  }

  private invokeSafe(label: string, fn: (() => void | Promise<void>) | undefined): void {
    if (!fn) return
    try {
      const res = fn()
      if (res && typeof (res as PromiseLike<void>).then === 'function') {
        Promise.resolve(res).catch((err) => {
          this.logger.error(`Error in ${label} callback: ${toError(err).message}`)
        })
      }
    }
    catch (err) {
      this.logger.error(`Error in ${label} callback: ${toError(err).message}`)
    }
  }

  /**
   * Attempt to win leadership via atomic `SET NX PX` (single-pass, no mutual recursion).
   */
  private async electLeader(): Promise<boolean> {
    if (!this.running) return false

    try {
      const leaderKey = this.getLeaderKey()
      const existing = await this.getCurrentLeaderEntry()

      if (existing && existing.instanceId === this.instanceId) {
        if (existing.term > this.currentTerm) {
          this.currentTerm = existing.term
        }
        if (!this.isLeader) {
          this.becomeLeader()
        }
        return true
      }

      if (existing) {
        this.recordLeaderChange(existing.instanceId)
        return false
      }

      const term = Number(await this.redisClient.send('INCR', [this.getTermKey()]))
      const beforeAcquire = Date.now()
      const value = this.formatLeaderValue(term, beforeAcquire)

      const acquired = await this.redisClient.send('SET', [
        leaderKey,
        value,
        'NX',
        'PX',
        this.leaderTimeout.toString(),
      ])

      if (!this.running) {
        if (acquired === 'OK') {
          this.currentTerm = term
          await this.releaseKeyAtomic()
        }
        return false
      }

      if (acquired === 'OK') {
        this.currentTerm = term
        this.becomeLeader(beforeAcquire)
        return true
      }

      // Another node won the race — record who won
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
      this.invokeSafe('onLeaderChanged', this.onLeaderChanged ? () => this.onLeaderChanged!(leaderId) : undefined)
    }
  }

  private becomeLeader(leaseStartMs: number = Date.now()): void {
    if (!this.running || this.isLeader) return

    this.isLeader = true
    this.currentLeaderId = this.instanceId
    this.lastSuccessfulHeartbeatAt = leaseStartMs
    this.logger.info(`Instance ${this.instanceId} became the leader (term ${this.currentTerm})`)

    this.startHeartbeat()
    this.invokeSafe('onBecomeLeader', this.onBecomeLeader)
  }

  private loseLeadership(): void {
    if (!this.isLeader) return

    this.isLeader = false
    this.logger.info(`Instance ${this.instanceId} lost leadership`)

    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }

    this.invokeSafe('onLeadershipLost', this.onLeadershipLost)
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }

    // Honor configured heartbeatInterval while guaranteeing <= leaderTimeout / 3
    const interval = Math.max(50, Math.min(this.heartbeatInterval, Math.floor(this.leaderTimeout / 3)))

    this.heartbeatTimer = setInterval(() => {
      if (!this.running || !this.isLeader || this.heartbeatInFlight) return
      const run = this.sendHeartbeat().finally(() => {
        if (this.heartbeatInFlight === run) {
          this.heartbeatInFlight = null
        }
      })
      this.heartbeatInFlight = run
    }, interval)

    if (typeof this.heartbeatTimer.unref === 'function') {
      this.heartbeatTimer.unref()
    }
  }

  private async sendHeartbeat(): Promise<void> {
    try {
      const beforeSend = Date.now()
      // Include currentTerm in CAS prefix so a stale term can never renew a newer term
      const renewed = await scriptLoader.execCommand(
        this.redisClient,
        'leaderHeartbeat',
        [this.getLeaderKey()],
        [
          `${this.instanceId}|${this.currentTerm}|`,
          this.formatLeaderValue(this.currentTerm, beforeSend),
          this.leaderTimeout.toString(),
        ],
      )

      if (Number(renewed) !== 1) {
        this.logger.warn(`Instance ${this.instanceId} failed CAS leader heartbeat — stepping down`)
        this.loseLeadership()
        return
      }

      this.lastSuccessfulHeartbeatAt = beforeSend
    }
    catch (err) {
      this.logger.error(`Error sending leader heartbeat: ${toError(err).message}`)
      // Prevent split-brain: step down locally if we haven't renewed within leaderTimeout
      if (this.isLeader && Date.now() - this.lastSuccessfulHeartbeatAt >= this.leaderTimeout) {
        this.logger.warn(`Instance ${this.instanceId} exceeded leaderTimeout without heartbeat renewal — stepping down`)
        this.loseLeadership()
      }
    }
  }

  private startWatchdog(): void {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer)
      this.watchdogTimer = null
    }

    const watchdogInterval = Math.max(50, Math.min(this.heartbeatInterval, Math.floor(this.leaderTimeout / 3)))
    this.watchdogTimer = setInterval(() => {
      if (!this.running || this.watchdogInFlight) return
      const run = this.checkLeadership().finally(() => {
        if (this.watchdogInFlight === run) {
          this.watchdogInFlight = null
        }
      })
      this.watchdogInFlight = run
    }, watchdogInterval)

    if (typeof this.watchdogTimer.unref === 'function') {
      this.watchdogTimer.unref()
    }
  }

  private async checkLeadership(): Promise<void> {
    try {
      const current = await this.getCurrentLeaderEntry()

      if (!current) {
        if (this.isLeader) {
          this.loseLeadership()
        }
        await this.electLeader()
        return
      }

      if (current.instanceId === this.instanceId) {
        if (current.term > this.currentTerm) {
          this.currentTerm = current.term
        }
        if (!this.isLeader) {
          this.becomeLeader()
        }
        return
      }

      if (this.isLeader) {
        this.loseLeadership()
      }
      this.recordLeaderChange(current.instanceId)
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
      [`${this.instanceId}|${this.currentTerm}|`],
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

  private formatLeaderValue(term: number, timestampMs: number = Date.now()): string {
    return `${this.instanceId}|${term}|${timestampMs}`
  }

  private getLeaderKey(): string {
    return `${this.keyPrefix}:current`
  }

  private getTermKey(): string {
    return `${this.keyPrefix}:term`
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.stop()
  }
}
