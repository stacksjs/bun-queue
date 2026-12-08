import type { Job } from './job'
import type { JobContract } from './job-base'
import type { BackoffOptions } from './types'
import { registerHandler } from './job-registry'
import { serializeJobContract } from './queue'
import { getQueueManager } from './queue-manager'
import { generateId } from './utils'

export interface QueuedClosure {
  type: 'handler'
  handlerName: string
  args: any[]
  ephemeral?: boolean
}

export interface DispatchChain {
  onQueue: (queue: string) => DispatchChain
  onConnection: (connection: string) => DispatchChain
  delay: (delay: number) => DispatchChain
  withDelay: (delay: number) => DispatchChain
  tries: (tries: number) => DispatchChain
  withTries: (tries: number) => DispatchChain
  timeout: (timeout: number) => DispatchChain
  withTimeout: (timeout: number) => DispatchChain
  backoff: (backoff: BackoffOptions) => DispatchChain
  withBackoff: (backoff: BackoffOptions) => DispatchChain
  tags: (...tags: string[]) => DispatchChain
  withTags: (...tags: string[]) => DispatchChain
  dispatch: () => Promise<Job<any>>
  dispatchSync: () => Promise<any>
  dispatchIf: (condition: boolean) => Promise<Job<any> | null>
  dispatchUnless: (condition: boolean) => Promise<Job<any> | null>
}

function clonePreservingPrototype<T extends object>(instance: T): T {
  return Object.assign(Object.create(Object.getPrototypeOf(instance)), instance)
}

export class DispatchableChain implements DispatchChain {
  private jobInstance: JobContract
  private args: any[]
  private queueName?: string
  private connectionName?: string
  private delayMs?: number
  private attempts?: number
  private timeoutMs?: number
  private backoffConfig?: BackoffOptions
  private jobTags: string[] = []

  constructor(job: JobContract, ...args: any[]) {
    this.jobInstance = job
    this.args = args
  }

  onQueue(queue: string): DispatchChain {
    this.queueName = queue
    return this
  }

  onConnection(connection: string): DispatchChain {
    this.connectionName = connection
    return this
  }

  delay(delay: number): DispatchChain {
    this.delayMs = delay
    return this
  }

  withDelay(delay: number): DispatchChain {
    return this.delay(delay)
  }

  tries(tries: number): DispatchChain {
    this.attempts = tries
    return this
  }

  withTries(tries: number): DispatchChain {
    return this.tries(tries)
  }

  timeout(timeout: number): DispatchChain {
    this.timeoutMs = timeout
    return this
  }

  withTimeout(timeout: number): DispatchChain {
    return this.timeout(timeout)
  }

  backoff(backoff: BackoffOptions): DispatchChain {
    this.backoffConfig = backoff
    return this
  }

  withBackoff(backoff: BackoffOptions): DispatchChain {
    return this.backoff(backoff)
  }

  tags(...tags: string[]): DispatchChain {
    this.jobTags.push(...tags)
    return this
  }

  withTags(...tags: string[]): DispatchChain {
    return this.tags(...tags)
  }

  private buildConfiguredJob(): JobContract {
    const job = clonePreservingPrototype(this.jobInstance)
    if (this.queueName !== undefined) job.queue = this.queueName
    if (this.connectionName !== undefined) job.connection = this.connectionName
    if (this.delayMs !== undefined) job.delay = this.delayMs
    if (this.attempts !== undefined) job.tries = this.attempts
    if (this.timeoutMs !== undefined) job.timeout = this.timeoutMs
    if (this.backoffConfig !== undefined) job.backoff = this.backoffConfig
    if (this.jobTags.length > 0) {
      job.tags = [...(job.tags || []), ...this.jobTags]
    }
    return job
  }

  async dispatch(): Promise<Job<any>> {
    const job = this.buildConfiguredJob()
    if (typeof job.dispatch === 'function') {
      return job.dispatch(...this.args)
    }

    const manager = getQueueManager()
    const conn = job.connection || manager.getDefaultConnection()
    const queue = manager.connection(conn).queue(job.queue || 'default')
    return queue.dispatchJob(job, ...this.args)
  }

  async dispatchSync(): Promise<any> {
    const job = this.buildConfiguredJob()
    if (typeof job.dispatchSync === 'function') {
      return job.dispatchSync(...this.args)
    }
    return job.handle(...this.args)
  }

  async dispatchIf(condition: boolean): Promise<Job<any> | null> {
    if (condition) {
      return this.dispatch()
    }
    return null
  }

  async dispatchUnless(condition: boolean): Promise<Job<any> | null> {
    if (!condition) {
      return this.dispatch()
    }
    return null
  }
}

export async function dispatch(job: JobContract, ...args: any[]): Promise<Job<any>> {
  if (typeof job.dispatch === 'function') {
    return job.dispatch(...args)
  }
  const manager = getQueueManager()
  const queue = manager.connection(job.connection).queue(job.queue || 'default')
  return queue.dispatchJob(job, ...args)
}

export async function dispatchSync(job: JobContract, ...args: any[]): Promise<any> {
  if (typeof job.dispatchSync === 'function') {
    return job.dispatchSync(...args)
  }
  return job.handle(...args)
}

export async function dispatchIf(condition: boolean, job: JobContract, ...args: any[]): Promise<Job<any> | null> {
  if (condition) {
    return dispatch(job, ...args)
  }
  return null
}

export async function dispatchUnless(condition: boolean, job: JobContract, ...args: any[]): Promise<Job<any> | null> {
  if (!condition) {
    return dispatch(job, ...args)
  }
  return null
}

export async function dispatchAfter(delay: number, job: JobContract, ...args: any[]): Promise<Job<any>> {
  if (typeof job.dispatchAfter === 'function') {
    return job.dispatchAfter(delay, ...args)
  }
  const configured = clonePreservingPrototype(job)
  configured.delay = delay
  return dispatch(configured, ...args)
}

export function chain(job: JobContract, ...args: any[]): DispatchChain {
  return new DispatchableChain(job, ...args)
}

/**
 * Dispatch jobs sequentially by wiring `dependsOn` between consecutive jobs so
 * job N+1 executes only after job N succeeds.
 */
export async function dispatchChain(jobs: JobContract[]): Promise<Job<any>[]> {
  if (jobs.length === 0) return []

  const manager = getQueueManager()
  const dispatched: Job<any>[] = []
  let previousJobId: string | undefined

  for (const job of jobs) {
    const conn = job.connection || manager.getDefaultConnection()
    const queue = manager.connection(conn).queue(job.queue || 'default')

    const queued = await queue.add(
      serializeJobContract(job, []),
      {
        delay: job.delay,
        attempts: job.tries,
        timeout: job.timeout,
        backoff: job.backoff,
        jobId: job.uniqueId?.(),
        dependsOn: previousJobId,
      },
    )

    dispatched.push(queued)
    previousJobId = queued.id
  }

  return dispatched
}

/**
 * Dispatch a registered named handler safely (zero `eval`/`Function` serialization).
 */
export async function dispatchHandler(
  handlerName: string,
  args: any[] = [],
  options: { queue?: string, connection?: string, delay?: number, attempts?: number, timeout?: number } = {},
): Promise<Job<QueuedClosure>> {
  const manager = getQueueManager()
  const queue = manager.connection(options.connection).queue<QueuedClosure>(options.queue || 'default')
  return queue.add(
    {
      type: 'handler',
      handlerName,
      args,
    },
    {
      delay: options.delay,
      attempts: options.attempts,
      timeout: options.timeout,
    },
  )
}

/**
 * Register a function in-process under an auto-generated handler ID and dispatch it safely
 * without ever serializing executable JavaScript code into Redis.
 */
export async function dispatchFunction(
  fn: (...args: any[]) => Promise<any> | any,
  args: any[] = [],
  options: { queue?: string, connection?: string, delay?: number, attempts?: number, timeout?: number } = {},
): Promise<Job<QueuedClosure>> {
  const handlerName = `fn:${fn.name || 'anonymous'}:${generateId()}`
  registerHandler(handlerName, fn)
  const manager = getQueueManager()
  const queue = manager.connection(options.connection).queue<QueuedClosure>(options.queue || 'default')
  return queue.add(
    {
      type: 'handler',
      handlerName,
      args,
      ephemeral: true,
    },
    {
      delay: options.delay,
      attempts: options.attempts,
      timeout: options.timeout,
    },
  )
}

// Re-export the unified Batch builder from `./jobs/bus` so there is only ONE batch API
export {
  batch,
  type BatchResult,
  type BusBatch as DispatchBatch,
  type BusBatchOptions as DispatchBatchOptions,
  JobBatch,
} from './jobs/bus'
