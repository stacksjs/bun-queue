import type { RedisClient } from 'bun'
import type { MetricsData } from './metrics'
import type { Queue } from './queue'
import type { JobStatus, Observable, ObservableOptions } from './types'
import { createLogger } from './logger'
import { generateId, normalizeHash, toError } from './utils'

export interface ObservableStats {
  timestamp: number
  queues: Record<string, {
    counts: Record<JobStatus, number>
    metrics: MetricsData | null
  }>
}

export class QueueObservable {
  private readonly redisClient: RedisClient
  private readonly prefix: string
  private readonly observables = new Map<string, Observable>()
  private readonly generations = new Map<string, number>()
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly queues = new Map<string, Queue>()
  private readonly registeredQueueNames = new Set<string>()
  private readonly logger = createLogger('observable')

  constructor(prefix: string, redisClient: RedisClient)
  constructor(redisClient: RedisClient, prefix?: string)
  constructor(prefixOrClient: string | RedisClient, clientOrPrefix?: RedisClient | string) {
    if (typeof prefixOrClient === 'string') {
      if (!clientOrPrefix || typeof clientOrPrefix === 'string') {
        throw new Error('QueueObservable requires a RedisClient instance')
      }
      this.prefix = prefixOrClient
      this.redisClient = clientOrPrefix
    }
    else {
      this.redisClient = prefixOrClient
      this.prefix = typeof clientOrPrefix === 'string' ? clientOrPrefix : 'queue'
    }
  }

  /**
   * Create a new observable for a list of queues.
   */
  async createObservable(
    queues: Queue[],
    options: ObservableOptions = {},
  ): Promise<Observable> {
    const id = generateId()
    const interval = Math.max(50, Math.floor(options.interval ?? 5000))
    const autoStart = options.autoStart !== false

    const queueNames = queues.map(q => q.name)
    for (const queue of queues) {
      this.queues.set(queue.name, queue)
    }

    const observable: Observable = {
      id,
      queues: queueNames,
      interval,
      running: false,
    }

    this.observables.set(id, observable)
    this.generations.set(id, 0)

    const observableKey = this.getObservableKey(id)
    await this.redisClient.send('HSET', [
      observableKey,
      'id',
      id,
      'queues',
      JSON.stringify(queueNames),
      'interval',
      interval.toString(),
      'running',
      'false',
    ])
    await this.redisClient.send('SADD', [this.getObservablesSetKey(), id])

    this.logger.debug(`Created observable ${id} for queues: ${queueNames.join(', ')}`)

    if (autoStart) {
      await this.startObservable(id)
    }

    return observable
  }

  /**
   * Register queue instances locally (useful after process restart before calling `startObservable`).
   */
  registerQueues(queues: Queue[]): void {
    for (const queue of queues) {
      this.queues.set(queue.name, queue)
      this.registeredQueueNames.add(queue.name)
    }
  }

  /**
   * Start monitoring an observable with generation-fenced polling (prevents duplicate loops).
   */
  async startObservable(observableId: string): Promise<void> {
    let observable = this.observables.get(observableId)
    if (!observable) {
      const fromRedis = await this.getObservable(observableId)
      if (!fromRedis) {
        throw new Error(`Observable ${observableId} not found`)
      }
      // It may say that it is running, but if so in another process, which may have died
      observable = { ...fromRedis, running: false }
      this.observables.set(observableId, observable)
    }

    if (observable.running) {
      this.logger.warn(`Observable ${observableId} is already running`)
      return
    }

    observable.running = true
    const nextGen = (this.generations.get(observableId) ?? 0) + 1
    this.generations.set(observableId, nextGen)

    try {
      await this.redisClient.send('HSET', [this.getObservableKey(observableId), 'running', 'true'])

      for (const queueName of observable.queues) {
        const queue = this.queues.get(queueName)
        queue?.events.emitObservableStarted(observableId)
      }

      this.startMonitoring(observableId, nextGen)
      this.logger.info(`Started observable ${observableId}`)
    }
    catch (err) {
      observable.running = false
      this.generations.set(observableId, nextGen + 1)
      throw err
    }
  }

  /**
   * Stop monitoring an observable and invalidate any in-flight poll via generation bump.
   */
  async stopObservable(observableId: string): Promise<void> {
    let observable = this.observables.get(observableId)
    if (!observable) {
      const fromRedis = await this.getObservable(observableId)
      if (!fromRedis) {
        throw new Error(`Observable ${observableId} not found`)
      }
      observable = fromRedis
      this.observables.set(observableId, observable)
    }

    observable.running = false
    this.generations.set(observableId, (this.generations.get(observableId) ?? 0) + 1)

    const timer = this.timers.get(observableId)
    if (timer) {
      clearTimeout(timer)
      this.timers.delete(observableId)
    }

    await this.redisClient.send('HSET', [this.getObservableKey(observableId), 'running', 'false'])

    for (const queueName of observable.queues) {
      const queue = this.queues.get(queueName)
      queue?.events.emitObservableStopped(observableId)
    }

    this.logger.info(`Stopped observable ${observableId}`)
  }

  /**
   * Remove an observable along with its `:stats` key and set membership.
   */
  async removeObservable(observableId: string): Promise<void> {
    const observable = this.observables.get(observableId)
    if (observable?.running) {
      await this.stopObservable(observableId)
    }

    this.observables.delete(observableId)
    this.generations.delete(observableId)

    await this.redisClient.send('DEL', [
      this.getObservableKey(observableId),
      this.getObservableStatsKey(observableId),
    ])
    await this.redisClient.send('SREM', [this.getObservablesSetKey(), observableId])

    // Prune unreferenced queues from local map, preserving queues registered via registerQueues()
    const referenced = new Set<string>()
    for (const obs of this.observables.values()) {
      for (const qName of obs.queues) referenced.add(qName)
    }
    for (const qName of Array.from(this.queues.keys())) {
      if (!referenced.has(qName) && !this.registeredQueueNames.has(qName)) {
        this.queues.delete(qName)
      }
    }

    this.logger.debug(`Removed observable ${observableId}`)
  }

  /**
   * Get all observables from the dedicated Redis Set (no blocking `KEYS` scan).
   */
  async getAllObservables(): Promise<Observable[]> {
    const ids = await this.redisClient.send('SMEMBERS', [this.getObservablesSetKey()]) as string[]
    if (!ids || ids.length === 0) return []

    const results = await Promise.all(ids.map(id => this.getObservable(id)))
    return results.filter((o): o is Observable => o !== null)
  }

  /**
   * Get a single observable by ID (handles object and flat-array HGETALL).
   */
  async getObservable(observableId: string): Promise<Observable | null> {
    const raw = await this.redisClient.send('HGETALL', [this.getObservableKey(observableId)])
    const data = normalizeHash(raw)
    if (!data) return null

    let queues: string[] = []
    try {
      queues = data.queues ? JSON.parse(data.queues) : []
    }
    catch {
      queues = []
    }

    return {
      id: observableId,
      queues,
      interval: Number.parseInt(data.interval || '5000', 10) || 5000,
      running: data.running === 'true',
    }
  }

  private startMonitoring(observableId: string, generation: number): void {
    const monitor = async (): Promise<void> => {
      const current = this.observables.get(observableId)
      if (!current || !current.running || this.generations.get(observableId) !== generation) {
        return
      }

      try {
        const stats: ObservableStats = {
          timestamp: Date.now(),
          queues: {},
        }

        await Promise.all(current.queues.map(async (queueName) => {
          const queue = this.queues.get(queueName)
          if (!queue) return

          const [counts, metrics] = await Promise.all([
            queue.getJobCounts(),
            queue.getMetrics(),
          ])

          stats.queues[queueName] = { counts, metrics }
        }))

        const latest = this.observables.get(observableId)
        if (!latest || !latest.running || this.generations.get(observableId) !== generation) {
          return
        }

        await this.redisClient.set(this.getObservableStatsKey(observableId), JSON.stringify(stats))
        this.logger.debug(`Updated stats for observable ${observableId}`)
      }
      catch (err) {
        this.logger.error(`Error monitoring observable ${observableId}: ${toError(err).message}`)
      }

      const after = this.observables.get(observableId)
      if (after && after.running && this.generations.get(observableId) === generation) {
        const timer = setTimeout(() => {
          void monitor()
        }, after.interval)
        if (typeof timer.unref === 'function') {
          timer.unref()
        }
        this.timers.set(observableId, timer)
      }
    }

    void monitor()
  }

  async getObservableStats(observableId: string): Promise<ObservableStats | null> {
    const raw = await this.redisClient.get(this.getObservableStatsKey(observableId))
    if (!raw) return null
    try {
      return JSON.parse(raw) as ObservableStats
    }
    catch {
      return null
    }
  }

  /**
   * Stop all tracked observables (iterating `this.observables`, not just `this.timers`,
   * so mid-await polls cannot leak or resurrect).
   */
  async closeAll(): Promise<void> {
    const ids = Array.from(this.observables.keys())
    for (const id of ids) {
      const obs = this.observables.get(id)
      if (obs?.running) {
        await this.stopObservable(id)
      }
    }
    this.timers.clear()
    this.queues.clear()
    this.registeredQueueNames.clear()
    this.logger.info('Closed all observables')
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.closeAll()
  }

  private getObservablesSetKey(): string {
    return `${this.prefix}:observables`
  }

  private getObservableKey(observableId: string): string {
    return `${this.prefix}:observable:${observableId}`
  }

  private getObservableStatsKey(observableId: string): string {
    return `${this.prefix}:observable:${observableId}:stats`
  }
}
