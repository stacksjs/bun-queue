import type { JobContract } from './job-base'

export type JobConstructor<T extends JobContract = JobContract> = new (..._args: any[]) => T
export type NamedJobHandler<TArgs extends any[] = any[], TResult = any> = (..._args: TArgs) => Promise<TResult> | TResult

const jobClassRegistry = new Map<string, JobConstructor>()
const handlerRegistry = new Map<string, NamedJobHandler>()

/**
 * Register a `JobBase` subclass so workers can rehydrate instances from Redis payloads.
 */
export function registerJob<T extends JobContract>(JobClass: JobConstructor<T>, name?: string): void {
  const key = name || JobClass.name
  if (key) {
    jobClassRegistry.set(key, JobClass)
  }
}

export function unregisterJob(name: string): boolean {
  return jobClassRegistry.delete(name)
}

export function getRegisteredJob(name: string): JobConstructor | undefined {
  return jobClassRegistry.get(name)
}

/** The name that a job class is registered under, by default the one of the class. */
export function getJobName(JobClass: JobConstructor): string {
  if (jobClassRegistry.get(JobClass.name) === JobClass) return JobClass.name
  for (const [name, registered] of jobClassRegistry) {
    if (registered === JobClass) return name
  }
  return JobClass.name
}

export function getRegisteredJobs(): string[] {
  return Array.from(jobClassRegistry.keys())
}

/**
 * Register a named handler function (safe alternative to serializing executable JS strings).
 */
export function registerHandler<TArgs extends any[] = any[], TResult = any>(
  name: string,
  handler: NamedJobHandler<TArgs, TResult>,
): void {
  handlerRegistry.set(name, handler)
}

export function unregisterHandler(name: string): boolean {
  return handlerRegistry.delete(name)
}

export function getRegisteredHandler(name: string): NamedJobHandler | undefined {
  return handlerRegistry.get(name)
}

export function clearJobRegistry(): void {
  jobClassRegistry.clear()
  handlerRegistry.clear()
}
