import type { QueueConfig, QueueEvents } from './types'
import { RedisClient } from 'bun'
import { config as globalConfig } from './config'
import { JobEvents } from './events'
import { createLogger } from './logger'
import { queueKeyPrefix, resolveRedisUrl, toError } from './utils'

/** Events about one process rather than the queue, which other processes have no use for. */
const LOCAL_EVENTS = new Set<string>([
  'ready',
  'error',
  'queueClosed',
  'leaderElected',
  'leadershipLost',
  'observableStarted',
  'observableStopped',
] satisfies Array<keyof QueueEvents>)

/** Events whose second argument is a job result: it may be large, so listeners read it from the job. */
const RESULT_EVENTS = new Set<string>(['jobCompleted', 'batchCompleted'] satisfies Array<keyof QueueEvents>)

export function eventsChannel(keyPrefix: string): string {
  return `${keyPrefix}:events`
}

/** The message that tells other processes about an event, or null if it only matters in this one. */
export function encodeEvent(event: string, args: unknown[]): string | null {
  if (LOCAL_EVENTS.has(event)) return null
  const sent = RESULT_EVENTS.has(event) ? args.slice(0, 1) : args
  return JSON.stringify([event, ...sent], (_key, value) => value instanceof Error ? { error: value.message } : value)
}

function decodeEvent(message: string): [event: string, ...args: unknown[]] {
  return JSON.parse(message, (_key, value) =>
    value && typeof value === 'object' && typeof value.error === 'string' ? new Error(value.error) : value)
}

/**
 * The events of a queue, whichever process they happen in. Emits the same events as
 * `queue.events`, except that `jobCompleted` and `batchCompleted` come without the result.
 *
 * Needs a Redis-compatible driver. Events that happen while disconnected are missed.
 *
 * @example
 * const events = new RemoteQueueEvents('emails', { redis: { url } })
 * events.on('jobFailed', (jobId, error) => console.error(jobId, error.message))
 * await events.ready
 */
export class RemoteQueueEvents extends JobEvents {
  /** Resolves once events arrive, and rejects if Redis cannot be reached. */
  readonly ready: Promise<void>
  private readonly client: RedisClient
  private readonly channel: string
  private closed = false

  constructor(queueName: string, options: QueueConfig = {}) {
    super(queueName, options.logLevel ?? globalConfig.logLevel)
    const driver = options.driver ?? globalConfig.driver
    if (driver === 'memory' || driver === 'database') {
      throw new Error(`The ${driver} driver cannot send events to other processes; use queue.events instead`)
    }
    this.channel = eventsChannel(queueKeyPrefix(queueName, options))
    // A subscribed connection can do nothing else, so this never uses a client from the options
    this.client = new RedisClient(resolveRedisUrl(options))

    const logger = createLogger('events')
    const subscribe = (): Promise<unknown> => this.client.subscribe(this.channel, this.receive)
    let connectedBefore = false
    this.client.onconnect = () => {
      // Bun reconnects by itself but does not subscribe again
      if (connectedBefore && !this.closed) {
        this.client.unsubscribe(this.channel).then(subscribe).catch(err => logger.error(`Could not subscribe to ${this.channel} again: ${toError(err).message}`))
      }
      connectedBefore = true
    }
    this.ready = subscribe().then(() => {})
    // Reported to whoever awaits it, and never as an unhandled rejection
    this.ready.catch(() => {})
  }

  private readonly receive = (message: string): void => {
    const [event, ...args] = decodeEvent(message)
    this.dispatch(event, args)
  }

  close(): void {
    this.closed = true
    this.client.close()
    this.removeAllListeners()
  }

  [Symbol.dispose](): void {
    this.close()
  }
}
