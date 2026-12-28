import type { Job } from './job'
import type { JobContract, JobMiddleware } from './job-base'
import type { LogLevel } from './types'
import { JobManualFailError, JobManualReleaseError, JobTimeoutError, UnprocessableJobError } from './errors'
import { isFinalFailure, untilAborted } from './job-execution'
import { getRegisteredHandler, getRegisteredJob, unregisterHandler } from './job-registry'
import { createLogger } from './logger'
import { JobMiddlewareStack } from './middleware'
import { toError } from './utils'

export interface JobProcessorOptions {
  logLevel?: LogLevel
}

export interface ProcessExecutionContext {
  maxTries?: number
  workerMiddleware?: JobMiddleware[]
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
  async process(job: Job<any>, ctx: ProcessExecutionContext = {}): Promise<any> {
    const jobData = job.data

    if (this.isJobClassPayload(jobData)) {
      return this.processJobClass(job, jobData, ctx)
    }

    if (this.isNamedHandlerPayload(jobData)) {
      return this.processNamedHandler(job, jobData, ctx)
    }

    throw new UnprocessableJobError(job.id)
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

  private resolveInstanceMiddleware(instance: JobContract, JobClass?: any): JobMiddleware[] {
    const rawProp = (instance as any).middleware
    if (typeof rawProp === 'function') {
      try {
        const res = rawProp.call(instance)
        return Array.isArray(res) ? res : []
      }
      catch {
        return []
      }
    }
    if (Array.isArray(rawProp) && rawProp.length > 0) {
      return rawProp
    }

    if (JobClass) {
      const staticMw = (JobClass as { middleware?: () => JobMiddleware[] }).middleware
      if (typeof staticMw === 'function') {
        try {
          const res = staticMw()
          return Array.isArray(res) ? res : []
        }
        catch {
          return []
        }
      }
      // Only instantiate 0-arg class as last resort if class actually has no required constructor args
      if (typeof JobClass === 'function' && JobClass.length === 0) {
        try {
          const defaults = new JobClass()
          const defMw = typeof defaults.middleware === 'function' ? defaults.middleware() : defaults.middleware
          if (Array.isArray(defMw) && defMw.length > 0) {
            return defMw
          }
        }
        catch {
          return []
        }
      }
    }

    return []
  }

  /**
   * Rehydrate a `JobBase` class instance from the registry and copy serialized payload properties.
   */
  private rehydrateJobInstance(jobData: any): { instance: JobContract, JobClass?: any } {
    if (jobData.job && typeof jobData.job.handle === 'function') {
      return { instance: jobData.job as JobContract }
    }

    const JobClass = getRegisteredJob(jobData.class)
    if (!JobClass) {
      throw new Error(
        `Job class "${jobData.class}" is not registered. Call registerJob(${jobData.class}) before processing.`,
      )
    }

    const instance = Object.create(JobClass.prototype) as JobContract
    const sourcePayload = jobData.payload ?? jobData.job ?? {}
    if (sourcePayload && typeof sourcePayload === 'object') {
      Object.assign(instance, sourcePayload)
    }

    return { instance, JobClass }
  }

  private async processJobClass(queueJob: Job<any>, jobData: any, ctx: ProcessExecutionContext = {}): Promise<any> {
    const { instance: jobInstance, JobClass } = this.rehydrateJobInstance(jobData)
    const args: any[] = Array.isArray(jobData.args) ? jobData.args : []
    const methodName: string = jobData.method || 'handle'

    jobInstance.job = queueJob
    ;(jobInstance as any)._inProcessor = true
    delete (jobInstance as any)._manualFailError
    delete (jobInstance as any)._manualReleaseDelayMs

    this.logger.debug(`Processing job class ${jobData.class}.${methodName} (job ${queueJob.id})`)

    const instanceMw = this.resolveInstanceMiddleware(jobInstance, JobClass)
    const allMiddleware: JobMiddleware[] = [
      ...(ctx.workerMiddleware || []),
      ...instanceMw,
    ]

    try {
      const invokeHandler = async (j: JobContract): Promise<any> => {
        const fn = (j as Record<string, any>)[methodName]
        if (typeof fn !== 'function') {
          throw new Error(`Method "${methodName}" not found on job class "${jobData.class}"`)
        }
        return fn.apply(j, args)
      }

      // Watching the signal here lets `failOnTimeout` and `failed()` see timeouts and cancellations
      const result = await untilAborted(
        queueJob.signal,
        new JobMiddlewareStack(jobInstance, allMiddleware).execute(invokeHandler),
      )

      // Route JobBase.fail() and JobBase.release() through canonical worker failure/retry paths
      const manualFailErr = (jobInstance as any)._manualFailError as Error | undefined
      if (manualFailErr) {
        throw new JobManualFailError(manualFailErr)
      }

      const manualReleaseMs = (jobInstance as any)._manualReleaseDelayMs as number | undefined
      if (manualReleaseMs !== undefined) {
        throw new JobManualReleaseError(manualReleaseMs)
      }

      return result
    }
    catch (rawError) {
      const error = toError(rawError)

      // Honor deleteWhenMissingModels when model-not-found error occurs
      if (
        jobInstance.deleteWhenMissingModels
        && ((error as any).modelNotFound === true || error.name === 'ModelNotFoundError')
      ) {
        this.logger.info(`Deleting job ${queueJob.id} (${jobData.class}) due to missing model`)
        await queueJob.remove().catch(() => {})
        return undefined
      }

      this.logger.error(`Job class ${jobData.class} failed: ${error.message}`)

      const isRelease = error instanceof JobManualReleaseError || typeof (error as any).releaseAfterSeconds === 'number'
      const maxExceptions = Number(jobInstance.maxExceptions)
      if (
        (error instanceof JobTimeoutError && jobInstance.failOnTimeout)
        || (!isRelease && maxExceptions > 0 && queueJob.attemptsMade + 1 >= maxExceptions)
      ) {
        ;(error as any).isTerminal = true
      }

      if (typeof jobInstance.failed === 'function' && isFinalFailure(queueJob, error, jobInstance.tries ?? ctx.maxTries)) {
        try {
          await jobInstance.failed(error)
        }
        catch (hookErr) {
          this.logger.error(`Error in ${jobData.class}.failed() hook: ${toError(hookErr).message}`)
        }
      }
      throw error
    }
    finally {
      delete (jobInstance as any)._inProcessor
    }
  }

  private async processNamedHandler(queueJob: Job<any>, jobData: any, ctx: ProcessExecutionContext = {}): Promise<any> {
    const handler = getRegisteredHandler(jobData.handlerName)
    if (!handler) {
      throw new Error(`Named handler "${jobData.handlerName}" is not registered`)
    }
    const args: any[] = Array.isArray(jobData.args) ? jobData.args : []
    const isEphemeral = Boolean(jobData.ephemeral)
    this.logger.debug(`Processing named handler "${jobData.handlerName}" (job ${queueJob.id})`)

    try {
      const result = await untilAborted(queueJob.signal, (async () => handler(...args))())
      if (isEphemeral) {
        unregisterHandler(jobData.handlerName)
      }
      return result
    }
    catch (err) {
      if (isEphemeral && isFinalFailure(queueJob, toError(err), ctx.maxTries)) {
        unregisterHandler(jobData.handlerName)
      }
      throw err
    }
  }

  /**
   * Process a job, aborting `job.signal` when `timeout` ms pass (default: the job's own timeout).
   */
  async processWithTimeout(
    job: Job<any>,
    timeout: number | undefined = job.opts.timeout,
    ctx: ProcessExecutionContext = {},
  ): Promise<any> {
    if (timeout === undefined || !Number.isFinite(timeout) || timeout <= 0) {
      return this.process(job, ctx)
    }

    const controller = new AbortController()
    job.signal = job.signal ? AbortSignal.any([job.signal, controller.signal]) : controller.signal
    const timer = setTimeout(() => controller.abort(new JobTimeoutError(timeout)), timeout)
    timer.unref?.()
    try {
      return await this.process(job, ctx)
    }
    finally {
      clearTimeout(timer)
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
