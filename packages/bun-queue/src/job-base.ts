import type { Job } from './job'
import type { BackoffOptions, JobOptions } from './types'
import { type JobConstructor, registerJob } from './job-registry'
import { JobMiddlewareStack } from './middleware'
import { getQueueManager } from './queue-manager'
import { JobTimeoutError } from './worker'

export interface JobMiddleware {
  handle: (job: JobContract, next: () => Promise<any>) => Promise<any>
}

export interface ShouldBeUnique {
  uniqueId: () => string
  uniqueFor?: number
}

export interface ShouldBatch {
  batchId?: string
}

export interface ShouldQueue {
  queue?: string
  connection?: string
  delay?: number
  tries?: number
  timeout?: number
  backoff?: BackoffOptions
  maxExceptions?: number
  deleteWhenMissingModels?: boolean
  failOnTimeout?: boolean
  middleware?: JobMiddleware[]
  tags?: string[]
  uniqueId?: () => string
}

export interface JobContract<TArgs extends any[] = any[], TResult = any> extends ShouldQueue {
  handle: (...args: TArgs) => Promise<TResult> | TResult
  failed?: (error: Error) => Promise<void> | void
  dispatch?: (...args: TArgs) => Promise<Job<any>>
  dispatchSync?: (...args: TArgs) => Promise<TResult>
  dispatchIf?: (condition: boolean, ...args: TArgs) => Promise<Job<any> | null>
  dispatchUnless?: (condition: boolean, ...args: TArgs) => Promise<Job<any> | null>
  dispatchAfter?: (delay: number, ...args: TArgs) => Promise<Job<any>>
  onQueue?: (queue: string) => this
  onConnection?: (connection: string) => this
  withDelay?: (delay: number) => this
  withTries?: (tries: number) => this
  withTimeout?: (timeout: number) => this
  withBackoff?: (backoff: BackoffOptions) => this
  withTags?: (...tags: string[]) => this
  withMiddleware?: (...middleware: JobMiddleware[]) => this
  job?: Job<any>
}

export interface InteractsWithQueue {
  job?: Job<any>
  attempts: () => number
  delete: () => Promise<void>
  fail: (exception?: Error | string) => Promise<void>
  release: (delay?: number) => Promise<void>
}

export interface Dispatchable<TArgs extends any[] = any[], TResult = any> {
  dispatch: (...args: TArgs) => Promise<Job<any>>
  dispatchSync: (...args: TArgs) => Promise<TResult>
  dispatchIf: (condition: boolean, ...args: TArgs) => Promise<Job<any> | null>
  dispatchUnless: (condition: boolean, ...args: TArgs) => Promise<Job<any> | null>
  dispatchAfter: (delay: number, ...args: TArgs) => Promise<Job<any>>
}

function cloneJobPreservingPrototype<T extends object>(instance: T): T {
  return Object.assign(Object.create(Object.getPrototypeOf(instance)), instance)
}

/**
 * Base class for Laravel-inspired job classes.
 * Automatically registers subclasses in `JobRegistry` so workers can rehydrate
 * instances cleanly after a Redis round-trip.
 */
export abstract class JobBase<TArgs extends any[] = any[], TResult = any>
implements JobContract<TArgs, TResult>, InteractsWithQueue, Dispatchable<TArgs, TResult> {
  queue?: string
  connection?: string
  delay?: number
  tries?: number = 3
  timeout?: number
  backoff?: BackoffOptions
  maxExceptions?: number
  deleteWhenMissingModels?: boolean = false
  failOnTimeout?: boolean = false
  middleware?: JobMiddleware[] = []
  tags?: string[] = []
  job?: Job<any>

  constructor() {
    const ctor = this.constructor as JobConstructor
    if (ctor && ctor !== (JobBase as unknown as JobConstructor)) {
      registerJob(ctor)
    }
  }

  abstract handle(...args: TArgs): Promise<TResult> | TResult

  uniqueId?(): string

  failed?(_error: Error): Promise<void> | void

  /**
   * Dispatch this job onto the configured queue, serializing only plain payload fields.
   */
  async dispatch(...args: TArgs): Promise<Job<any>> {
    const manager = getQueueManager()
    const connection = this.connection || manager.getDefaultConnection()
    const queueName = this.queue || 'default'

    const queue = manager.connection(connection).queue(queueName)
    return queue.dispatchJob(this, ...args)
  }

  /**
   * Execute this job synchronously right now (running its middleware stack and timeout).
   */
  async dispatchSync(...args: TArgs): Promise<TResult> {
    const execute = async (): Promise<TResult> => {
      if (this.middleware && this.middleware.length > 0) {
        const stack = new JobMiddlewareStack(this, this.middleware)
        return stack.execute(async () => this.handle(...args))
      }
      return this.handle(...args)
    }

    if (this.timeout && this.timeout > 0) {
      let handle: ReturnType<typeof setTimeout> | null = null
      try {
        const timeoutPromise = new Promise<never>((_, reject) => {
          handle = setTimeout(() => reject(new JobTimeoutError(this.timeout!)), this.timeout)
          if (typeof handle.unref === 'function') handle.unref()
        })
        return await Promise.race([execute(), timeoutPromise])
      }
      finally {
        if (handle) clearTimeout(handle)
      }
    }

    return execute()
  }

  async dispatchIf(condition: boolean, ...args: TArgs): Promise<Job<any> | null> {
    if (condition) {
      return this.dispatch(...args)
    }
    return null
  }

  async dispatchUnless(condition: boolean, ...args: TArgs): Promise<Job<any> | null> {
    if (!condition) {
      return this.dispatch(...args)
    }
    return null
  }

  /**
   * Dispatch this job with a delay without mutating `this.delay`.
   */
  async dispatchAfter(delay: number, ...args: TArgs): Promise<Job<any>> {
    const cloned = cloneJobPreservingPrototype(this)
    cloned.delay = delay
    return cloned.dispatch(...args)
  }

  onQueue(queue: string): this {
    this.queue = queue
    return this
  }

  onConnection(connection: string): this {
    this.connection = connection
    return this
  }

  withDelay(delay: number): this {
    this.delay = delay
    return this
  }

  withTries(tries: number): this {
    this.tries = tries
    return this
  }

  withTimeout(timeout: number): this {
    this.timeout = timeout
    return this
  }

  withBackoff(backoff: BackoffOptions): this {
    this.backoff = backoff
    return this
  }

  withTags(...tags: string[]): this {
    this.tags = [...(this.tags || []), ...tags]
    return this
  }

  withMiddleware(...middleware: JobMiddleware[]): this {
    this.middleware = [...(this.middleware || []), ...middleware]
    return this
  }

  attempts(): number {
    return this.job?.attemptsMade ?? 0
  }

  async delete(): Promise<void> {
    if (this.job) {
      await this.job.remove()
    }
  }

  async fail(exception?: Error | string): Promise<void> {
    if (this.job) {
      const error = typeof exception === 'string' ? new Error(exception) : (exception || new Error('Job failed'))
      await this.job.moveToFailed(error)
    }
  }

  /**
   * Release the job back onto the queue after `delay` ms (default 0), preserving
   * original arguments, options, and attemptsMade without creating circular JSON.
   */
  async release(delay = 0): Promise<void> {
    if (!this.job) return

    const delayMs = Math.max(0, delay)
    const releaseErr = new Error(`Job released back to queue${delayMs > 0 ? ` for ${delayMs}ms` : ''}`)
    if (delayMs > 0) {
      await this.job.moveToDelayedRetry(releaseErr, Date.now() + delayMs)
    }
    else {
      await this.job.retryImmediately(releaseErr)
    }
  }
}

export type JobDispatchOptions = Pick<JobOptions, 'delay' | 'attempts' | 'timeout' | 'backoff' | 'priority'>
