import type { RedisClient } from 'bun'
import type { Queue } from './queue'
import { createLogger } from './logger'
import { toError } from './utils'

/** How long to wait before trying again to listen, after that failed (ms). */
const RETRY_MS = 5000

const signalsOf = new WeakMap<RedisClient, WorkSignals>()

/**
 * The channels that tell about new jobs of a queue. The scripts publish to the name of a key that
 * workers take jobs from: `waiting` and `prioritized` when they get their first job, `delayed`
 * when the job that is due first changes. Whoever finds jobs there keeps taking them, so that
 * is enough to have every job noticed.
 */
function channelsOf(queue: Queue<any>): string[] {
  return ['waiting', 'prioritized', 'delayed'].map(key => queue.getKey(key))
}

/**
 * Wakes the workers of queues when any process has work for them, so that they need not poll.
 * The queues that share a Redis client also share one more connection, which only listens and is
 * only open while there are workers.
 */
export class WorkSignals {
  private readonly queues = new Set<Queue<any>>()
  /** The channels that are being listened to. */
  private readonly live = new Set<string>()
  private readonly logger = createLogger('work-signals')
  private subscriber: RedisClient | null = null
  private syncing = false
  private outdated = false
  private lastFailure = 0

  private constructor(private readonly client: RedisClient) {}

  static for(client: RedisClient): WorkSignals {
    let signals = signalsOf.get(client)
    if (!signals) signalsOf.set(client, signals = new WorkSignals(client))
    return signals
  }

  watch(queue: Queue<any>): void {
    this.queues.add(queue)
    void this.sync()
  }

  unwatch(queue: Queue<any>): void {
    this.queues.delete(queue)
    void this.sync()
  }

  /** Whether every new job of `queue` is noticed. If not, its workers have to poll. */
  isLive(queue: Queue<any>): boolean {
    if (channelsOf(queue).every(channel => this.live.has(channel))) return true
    if (!this.syncing && this.queues.has(queue) && Date.now() - this.lastFailure > RETRY_MS) void this.sync()
    return false
  }

  /** Listen to the channels of the queues there are now, and to no others. */
  private async sync(): Promise<void> {
    this.outdated = true
    if (this.syncing) return
    this.syncing = true
    try {
      while (this.outdated) {
        this.outdated = false
        if (this.queues.size === 0) {
          this.disconnect()
          continue
        }
        const subscriber = this.subscriber ??= await this.connect()
        const wanted = new Set([...this.queues].flatMap(channelsOf))
        const added = [...wanted].filter(channel => !this.live.has(channel))
        const removed = [...this.live].filter(channel => !wanted.has(channel))
        if (added.length > 0) await subscriber.subscribe(added, this.receive)
        for (const channel of removed) {
          this.live.delete(channel)
          await subscriber.unsubscribe(channel)
        }
        // The connection may have been lost meanwhile
        if (this.subscriber !== subscriber) continue
        for (const channel of added) this.live.add(channel)
        // Jobs may have come before anyone listened
        if (added.length > 0) this.wake(queue => channelsOf(queue).some(channel => added.includes(channel)))
      }
    }
    catch (err) {
      this.lastFailure = Date.now()
      this.disconnect()
      this.logger.debug(`Workers poll for jobs, as Redis does not tell about them: ${toError(err).message}`)
    }
    finally {
      this.syncing = false
    }
  }

  private async connect(): Promise<RedisClient> {
    const subscriber = await this.client.duplicate()
    if (!subscriber.connected) await subscriber.connect()
    // Bun connects again by itself, but without the subscriptions
    subscriber.onconnect = () => this.reconnect(subscriber)
    subscriber.onclose = () => this.reconnect(subscriber)
    return subscriber
  }

  private reconnect(subscriber: RedisClient): void {
    if (this.subscriber !== subscriber) return
    this.disconnect()
    this.wake()
    void this.sync()
  }

  private disconnect(): void {
    const { subscriber } = this
    this.subscriber = null
    this.live.clear()
    subscriber?.close()
  }

  private readonly receive = (_message: string, channel: string): void => {
    this.wake(queue => channelsOf(queue).includes(channel))
  }

  private wake(concerned: (queue: Queue<any>) => boolean = () => true): void {
    for (const queue of this.queues) {
      if (concerned(queue)) queue.wakeWorker()
    }
  }
}
