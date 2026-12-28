import type { Logger } from './logger'
import type { LogLevel, QueueEvents } from './types'
import { EventEmitter } from 'node:events'
import { createLogger } from './logger'
import { toError } from './utils'

/**
 * Call every listener of `event`, logging what listeners throw or reject with instead of
 * letting it reach the job being processed. `rawListeners()` keeps `once()` working.
 */
export function emitSafely(emitter: EventEmitter, event: string, args: unknown[], logger: Logger): void {
  const report = (err: unknown): void => logger.error(`Error in "${event}" listener: ${toError(err).message}`)
  for (const listener of emitter.rawListeners(event)) {
    try {
      const result: unknown = listener.apply(emitter, args)
      if (result instanceof Promise) result.catch(report)
    }
    catch (err) {
      report(err)
    }
  }
}

export interface EventPublisher {
  (event: string, args: unknown[]): void
}

export class JobEvents extends EventEmitter {
  private readonly logger = createLogger('events')
  private readonly queueName: string
  /** Also told about every event, to pass it on to other processes. */
  publisher: EventPublisher | null = null

  constructor(queueName: string, logLevel?: LogLevel) {
    super()
    this.queueName = queueName
    // Every awaited job and followed batch listens, so many listeners are no sign of a leak
    this.setMaxListeners(0)
    if (logLevel) {
      this.logger.setLevel(logLevel)
    }
  }

  override on<K extends keyof QueueEvents>(event: K, listener: QueueEvents[K]): this
  override on(event: string | symbol, listener: (...args: any[]) => void): this
  override on(event: string | symbol, listener: (...args: any[]) => void): this {
    return super.on(event, listener)
  }

  override once<K extends keyof QueueEvents>(event: K, listener: QueueEvents[K]): this
  override once(event: string | symbol, listener: (...args: any[]) => void): this
  override once(event: string | symbol, listener: (...args: any[]) => void): this {
    return super.once(event, listener)
  }

  override off<K extends keyof QueueEvents>(event: K, listener: QueueEvents[K]): this
  override off(event: string | symbol, listener: (...args: any[]) => void): this
  override off(event: string | symbol, listener: (...args: any[]) => void): this {
    return super.off(event, listener)
  }

  override addListener<K extends keyof QueueEvents>(event: K, listener: QueueEvents[K]): this
  override addListener(event: string | symbol, listener: (...args: any[]) => void): this
  override addListener(event: string | symbol, listener: (...args: any[]) => void): this {
    return super.addListener(event, listener)
  }

  override removeListener<K extends keyof QueueEvents>(event: K, listener: QueueEvents[K]): this
  override removeListener(event: string | symbol, listener: (...args: any[]) => void): this
  override removeListener(event: string | symbol, listener: (...args: any[]) => void): this {
    return super.removeListener(event, listener)
  }

  /** Call the listeners of this instance only. */
  protected dispatch(event: string, args: unknown[]): void {
    emitSafely(this, event, args, this.logger)
  }

  private safeEmit(event: string, ...args: any[]): void {
    this.publisher?.(event, args)
    this.dispatch(event, args)
  }

  emitJobAdded(jobId: string, name: string): void {
    this.logger.debug(`Job ${jobId} added to queue ${this.queueName}`)
    this.safeEmit('jobAdded', jobId, name)
  }

  emitJobRemoved(jobId: string): void {
    this.logger.debug(`Job ${jobId} removed from queue ${this.queueName}`)
    this.safeEmit('jobRemoved', jobId)
  }

  emitJobCompleted(jobId: string, result: any): void {
    this.logger.debug(`Job ${jobId} completed in queue ${this.queueName}`)
    this.safeEmit('jobCompleted', jobId, result)
  }

  emitJobFailed(jobId: string, error: unknown): void {
    const err = toError(error)
    this.logger.debug(`Job ${jobId} failed in queue ${this.queueName}: ${err.message}`)
    this.safeEmit('jobFailed', jobId, err)
  }

  emitJobProgress(jobId: string, progress: number): void {
    this.logger.debug(`Job ${jobId} progress updated to ${progress}% in queue ${this.queueName}`)
    this.safeEmit('jobProgress', jobId, progress)
  }

  emitJobActive(jobId: string): void {
    this.logger.debug(`Job ${jobId} started processing in queue ${this.queueName}`)
    this.safeEmit('jobActive', jobId)
  }

  emitJobStalled(jobId: string): void {
    this.logger.warn(`Job ${jobId} stalled in queue ${this.queueName}`)
    this.safeEmit('jobStalled', jobId)
  }

  emitJobDelayed(jobId: string, delay: number): void {
    this.logger.debug(`Job ${jobId} delayed by ${delay}ms in queue ${this.queueName}`)
    this.safeEmit('jobDelayed', jobId, delay)
  }

  emitJobRetried(jobId: string, attemptsMade: number): void {
    this.logger.debug(`Job ${jobId} scheduled for retry (attempt ${attemptsMade}) in queue ${this.queueName}`)
    this.safeEmit('jobRetried', jobId, attemptsMade)
  }

  emitQueuePaused(queueName: string): void {
    this.safeEmit('queuePaused', queueName)
  }

  emitQueueResumed(queueName: string): void {
    this.safeEmit('queueResumed', queueName)
  }

  emitQueueDrained(queueName: string): void {
    this.safeEmit('queueDrained', queueName)
  }

  emitQueueObliterated(queueName: string): void {
    this.safeEmit('queueObliterated', queueName)
  }

  emitQueueClosed(queueName: string): void {
    this.safeEmit('queueClosed', queueName)
  }

  emitCronScheduled(jobId: string, nextRunAt: number): void {
    this.safeEmit('cronScheduled', jobId, nextRunAt)
  }

  emitLeaderElected(instanceId: string, term: number): void {
    this.safeEmit('leaderElected', instanceId, term)
  }

  emitLeadershipLost(instanceId: string): void {
    this.safeEmit('leadershipLost', instanceId)
  }

  emitReady(): void {
    this.logger.info(`Queue ${this.queueName} is ready`)
    this.safeEmit('ready')
  }

  emitError(error: unknown): void {
    const err = toError(error)
    this.logger.error(`Queue ${this.queueName} error: ${err.message}`)
    if (this.listenerCount('error') > 0) {
      this.safeEmit('error', err)
    }
  }

  emitBatchAdded(batchId: string, jobIds: string[]): void {
    this.logger.debug(`Batch ${batchId} with ${jobIds.length} jobs added to queue ${this.queueName}`)
    this.safeEmit('batchAdded', batchId, jobIds)
  }

  emitBatchCompleted(batchId: string, results: any[]): void {
    this.logger.debug(`Batch ${batchId} completed in queue ${this.queueName}`)
    this.safeEmit('batchCompleted', batchId, results)
  }

  emitBatchFailed(batchId: string, errors: Error[]): void {
    this.logger.debug(`Batch ${batchId} failed in queue ${this.queueName}`)
    this.safeEmit('batchFailed', batchId, errors)
  }

  emitBatchProgress(batchId: string, progress: number): void {
    this.logger.debug(`Batch ${batchId} progress updated to ${progress}% in queue ${this.queueName}`)
    this.safeEmit('batchProgress', batchId, progress)
  }

  emitGroupCreated(groupName: string): void {
    this.logger.debug(`Group ${groupName} created for queue ${this.queueName}`)
    this.safeEmit('groupCreated', groupName)
  }

  emitGroupRemoved(groupName: string): void {
    this.logger.debug(`Group ${groupName} removed from queue ${this.queueName}`)
    this.safeEmit('groupRemoved', groupName)
  }

  emitObservableStarted(observableId: string): void {
    this.logger.debug(`Observable ${observableId} started for queue ${this.queueName}`)
    this.safeEmit('observableStarted', observableId)
  }

  emitObservableStopped(observableId: string): void {
    this.logger.debug(`Observable ${observableId} stopped for queue ${this.queueName}`)
    this.safeEmit('observableStopped', observableId)
  }

  emitJobMovedToDeadLetter(jobId: string, deadLetterQueueName: string, reason: string): void {
    this.logger.debug(`Job ${jobId} moved to dead letter queue ${deadLetterQueueName}: ${reason}`)
    this.safeEmit('jobMovedToDeadLetter', jobId, deadLetterQueueName, reason)
  }

  emitJobRepublishedFromDeadLetter(jobId: string, originalQueueName: string): void {
    this.logger.debug(`Job ${jobId} republished from dead letter queue to ${originalQueueName}`)
    this.safeEmit('jobRepublishedFromDeadLetter', jobId, originalQueueName)
  }
}
