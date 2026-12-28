import type { JobContract, JobMiddleware } from './job-base'
import type { JobConstructor } from './job-registry'
import {
  CircuitBreakerMiddleware,
  FailureMiddleware,
  LoggingMiddleware,
  RateLimitMiddleware,
  SkipIfBatchCancelledMiddleware,
  SkipIfMiddleware,
  ThrottleMiddleware,
  ThrottlesExceptionsMiddleware,
  UniqueJobMiddleware,
  WithoutOverlappingMiddleware,
} from './middleware'

type MiddlewareClass = new (..._args: any[]) => JobMiddleware

/**
 * How a job in the queue refers to its middleware: by class and settings, or, for one with
 * functions in it, by its position in what the job's class sets.
 */
export type StoredMiddleware = { class: string, options: Record<string, unknown> } | { inherited: number }

const classes = new Map<string, MiddlewareClass>()
const names = new Map<unknown, string>()

/**
 * Let jobs with middleware of this class be queued when it was added to the single job, as
 * with `withMiddleware()`. The worker has to register it too. It is stored with its fields,
 * which have to be plain data, and restored without calling the constructor.
 */
export function registerMiddleware(MiddlewareClass: MiddlewareClass, name: string = MiddlewareClass.name): void {
  classes.set(name, MiddlewareClass)
  names.set(MiddlewareClass, name)
}

// With names, so that minified applications understand each other
for (const [name, builtIn] of Object.entries({
  CircuitBreakerMiddleware,
  FailureMiddleware,
  LoggingMiddleware,
  RateLimitMiddleware,
  SkipIfBatchCancelledMiddleware,
  SkipIfMiddleware,
  ThrottleMiddleware,
  ThrottlesExceptionsMiddleware,
  UniqueJobMiddleware,
  WithoutOverlappingMiddleware,
})) registerMiddleware(builtIn, name)

function isPlainData(value: unknown): boolean {
  if (value === null || value === undefined || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (Array.isArray(value)) return value.every(isPlainData)
  return typeof value === 'object'
    && Object.getPrototypeOf(value) === Object.prototype
    && Object.values(value).every(isPlainData)
}

function resolve(value: unknown, job: JobContract): JobMiddleware[] | undefined {
  const list: unknown = typeof value === 'function' ? value.call(job) : value
  if (list === undefined || list === null) return undefined
  if (!Array.isArray(list)) throw new TypeError(`The middleware of ${job.constructor.name} is not an array`)
  return list
}

/** What the class of a job gives to every job from a method or a static method. */
function sharedMiddleware(job: JobContract, JobClass: JobConstructor): JobMiddleware[] | undefined {
  const { prototype, middleware } = JobClass as JobConstructor & { middleware?: unknown }
  return resolve(prototype?.middleware, job) ?? resolve(middleware, job)
}

/** Like `sharedMiddleware`, or else from a field, whose value takes an instance to know. */
function inheritedMiddleware(job: JobContract, JobClass: JobConstructor): JobMiddleware[] {
  const shared = sharedMiddleware(job, JobClass)
  if (shared) return shared
  if (JobClass.length > 0) return []
  const instance = new JobClass()
  return resolve(instance.middleware, instance) ?? []
}

function ownMiddleware(job: JobContract): JobMiddleware[] | undefined {
  return Object.hasOwn(job, 'middleware') ? resolve(job.middleware, job) : undefined
}

/** The middleware of a job that was not read from a queue. */
export function middlewareOf(job: JobContract): JobMiddleware[] {
  const own = ownMiddleware(job)
  // `JobBase` starts with an empty list, so that one does not replace what the class has
  return own?.length ? own : sharedMiddleware(job, job.constructor as JobConstructor) ?? []
}

/**
 * Describe the middleware of a job for the queue. Returns undefined if the worker gets it from the class alone.
 */
export function storeMiddleware(job: JobContract): StoredMiddleware[] | undefined {
  const own = ownMiddleware(job)
  if (!own?.length) return sharedMiddleware(job, job.constructor as JobConstructor) ? undefined : []

  let inherited: JobMiddleware[] | undefined
  return own.map((middleware, i) => {
    const name = names.get(middleware.constructor)
    if (name && isPlainData({ ...middleware })) return { class: name, options: { ...middleware } }
    inherited ??= inheritedMiddleware(job, job.constructor as JobConstructor)
    if (inherited[i]?.constructor === middleware.constructor) return { inherited: i }
    const label = middleware.constructor?.name || 'middleware'
    throw new Error(name
      ? `${label} of ${job.constructor.name} can't be queued with a single job, because it has functions or objects in it. Return it from a static middleware() method of the class instead.`
      : `${label} of ${job.constructor.name} can't be queued with a single job. Call registerMiddleware(${label}) in every process, or return it from a static middleware() method of the class.`)
  })
}

/** The middleware of a job that was read from a queue. */
export function restoreMiddleware(
  stored: StoredMiddleware[] | undefined,
  job: JobContract,
  JobClass: JobConstructor,
): JobMiddleware[] {
  if (!stored) return inheritedMiddleware(job, JobClass)
  let inherited: JobMiddleware[] | undefined
  return stored.map((entry) => {
    if ('inherited' in entry) {
      inherited ??= inheritedMiddleware(job, JobClass)
      const middleware = inherited[entry.inherited]
      if (!middleware) throw new Error(`${JobClass.name} no longer has the middleware that this job was queued with`)
      return middleware
    }
    const Restored = classes.get(entry.class)
    if (!Restored) throw new Error(`Middleware "${entry.class}" is not registered. Call registerMiddleware(${entry.class}) before processing.`)
    return Object.assign(Object.create(Restored.prototype), entry.options)
  })
}
