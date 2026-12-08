import type { Job } from './job'
import type { JobContract } from './job-base'
import type { LogLevel } from './types'
import { getRegisteredHandler, getRegisteredJob } from './job-registry'
import { createLogger } from './logger'
import { JobMiddlewareStack } from './middleware'
import { toError } from './utils'
import { JobTimeoutError } from './worker'

export interface JobProcessorOptions {
  logLevel?: LogLevel
}

export class JobProcessor {
  private readonly logger = createLogger('processor')

  constructor(options: JobProcessorOptions = {}) {
    if (options.logLevel) {
      this.logger.setLevel(options.logLevel)
    }
  }

  /**
   * Process a job, rehydrating registered `JobBase` classes or named handlers
   * cleanly from Redis JSON payloads.
   */
  async process(job: Job<any>): Promise<any> {
    const jobData = job.data

    if (this.isJobClassPayload(jobData)) {
      return this.processJobClass(job, jobData)
    }

    if (this.isNamedHandlerPayload(jobData)) {
      return this.processNamedHandler(job, jobData)
    }

    return jobData
  }

  private isJobClassPayload(data: any): boolean {
    return Boolean(
      data
      && typeof data === 'object'
      && typeof data.class === 'string'
      && typeof data.method === 'string'
      && (data.payload !== undefined || data.job !== undefined),
    )
  }

  private isNamedHandlerPayload(data: any): boolean {
    return Boolean(
      data
      && typeof data === 'object'
      && data.type === 'handler'
      && typeof data.handlerName === 'string',
    )
  }

  /**
   * Rehydrate a `JobBase` class instance from the registry and copy serialized payload properties.
   */
  private rehydrateJobInstance(jobData: any): JobContract {
    // Support in-memory pre-instantiated object if it already has a live handle() method
    if (jobData.job && typeof jobData.job.handle === 'function') {
      return jobData.job as JobContract
    }

    const JobClass = getRegisteredJob(jobData.class)
    if (!JobClass) {
      throw new Error(
        `Job class "${jobData.class}" is not registered. Call registerJob(${jobData.class}) before processing.`,
      )
    }

    // Create instance without invoking constructor side-effects/required args, preserving prototype & default fields
    const instance = Object.create(JobClass.prototype) as JobContract
    const sourcePayload = jobData.payload ?? jobData.job ?? {}
    if (sourcePayload && typeof sourcePayload === 'object') {
      Object.assign(instance, sourcePayload)
    }

    // If middleware wasn't serialized (it contains class instances), pick up default middleware from a fresh instance if constructible
    if (!instance.middleware) {
      try {
        const defaults = new JobClass()
        if (defaults.middleware?.length) {
          instance.middleware = defaults.middleware
        }
      }
      catch {
        instance.middleware = []
      }
    }

    return instance
  }

  private async processJobClass(queueJob: Job<any>, jobData: any): Promise<any> {
    const jobInstance = this.rehydrateJobInstance(jobData)
    const args: any[] = Array.isArray(jobData.args) ? jobData.args : []
    const methodName: string = jobData.method || 'handle'

    jobInstance.job = queueJob

    this.logger.debug(`Processing job class ${jobData.class}.${methodName} (job ${queueJob.id})`)

    try {
      const middlewares = jobInstance.middleware || []
      if (middlewares.length > 0) {
        const stack = new JobMiddlewareStack(jobInstance, middlewares)
        return await stack.execute(async (j) => {
          const fn = (j as Record<string, any>)[methodName]
          if (typeof fn !== 'function') {
            throw new Error(`Method "${methodName}" not found on job class "${jobData.class}"`)
          }
          return fn.apply(j, args)
        })
      }

      const fn = (jobInstance as Record<string, any>)[methodName]
      if (typeof fn !== 'function') {
        throw new Error(`Method "${methodName}" not found on job class "${jobData.class}"`)
      }
      return await fn.apply(jobInstance, args)
    }
    catch (rawError) {
      const error = toError(rawError)
      this.logger.error(`Job class ${jobData.class} failed: ${error.message}`)
      if (typeof jobInstance.failed === 'function') {
        try {
          await jobInstance.failed(error)
        }
        catch (hookErr) {
          this.logger.error(`Error in ${jobData.class}.failed() hook: ${toError(hookErr).message}`)
        }
      }
      throw error
    }
  }

  private async processNamedHandler(queueJob: Job<any>, jobData: any): Promise<any> {
    const handler = getRegisteredHandler(jobData.handlerName)
    if (!handler) {
      throw new Error(`Named handler "${jobData.handlerName}" is not registered`)
    }
    const args: any[] = Array.isArray(jobData.args) ? jobData.args : []
    this.logger.debug(`Processing named handler "${jobData.handlerName}" (job ${queueJob.id})`)
    return await handler(...args)
  }

  /**
   * Process a job with a properly cleaned-up timeout (never leaks timers).
   */
  async processWithTimeout(job: Job<any>, timeout?: number): Promise<any> {
    const actualTimeout = timeout ?? job.opts.timeout ?? 30000
    if (!Number.isFinite(actualTimeout) || actualTimeout <= 0) {
      return this.process(job)
    }

    let timeoutHandle: ReturnType<typeof setTimeout> | null = null
    try {
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(() => {
          reject(new JobTimeoutError(actualTimeout))
        }, actualTimeout)
        if (typeof timeoutHandle.unref === 'function') {
          timeoutHandle.unref()
        }
      })

      return await Promise.race([this.process(job), timeoutPromise])
    }
    finally {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle)
      }
    }
  }
}

export function createJobProcessor(options?: JobProcessorOptions): JobProcessor {
  return new JobProcessor(options)
}

let globalJobProcessor: JobProcessor | null = null

export function getGlobalJobProcessor(options?: JobProcessorOptions): JobProcessor {
  if (!globalJobProcessor || options) {
    globalJobProcessor = new JobProcessor(options)
  }
  return globalJobProcessor
}

export function setGlobalJobProcessor(processor: JobProcessor): void {
  globalJobProcessor = processor
}
