export class JobTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Job timed out after ${timeoutMs}ms`)
    this.name = 'JobTimeoutError'
  }
}

export class JobExpiredError extends Error {
  readonly isTerminal = true
  constructor(jobId: string) {
    super(`Job ${jobId} expired before execution (TTL exceeded)`)
    this.name = 'JobExpiredError'
  }
}

/** A job was not run because a job it depends on failed (`onDependencyFail: 'fail'`). */
export class JobDependencyError extends Error {
  readonly isTerminal = true
  constructor(reason: string) {
    super(reason)
    this.name = 'JobDependencyError'
  }
}

export class JobCancelledError extends Error {
  readonly isTerminal = true
  constructor(reason = 'Job cancelled') {
    super(reason)
    this.name = 'JobCancelledError'
  }
}

/** Another worker holds the job's lock. The job goes back to the queue without using an attempt. */
export class LockContentionError extends Error {
  readonly releaseAfterSeconds = 1
  constructor(jobId: string) {
    super(`Failed to acquire lock for job ${jobId}`)
    this.name = 'LockContentionError'
  }
}

/** The job was taken back or removed while it ran, so this worker may no longer change it. */
export class JobLeaseLostError extends Error {
  constructor(jobId: string) {
    super(`Lost the lease on job ${jobId}`)
    this.name = 'JobLeaseLostError'
  }
}

/** The worker stopped before the job finished. The job goes back to the queue without using an attempt. */
export class WorkerShutdownError extends Error {
  readonly releaseAfterSeconds = 0
  constructor() {
    super('Worker shut down before the job finished')
    this.name = 'WorkerShutdownError'
  }
}

/** The job's data names neither a job class nor a registered handler. */
export class UnprocessableJobError extends Error {
  readonly isTerminal = true
  constructor(jobId: string) {
    super(`Job ${jobId} is neither a job class nor a named handler; run it with queue.process()`)
    this.name = 'UnprocessableJobError'
  }
}

export class JobManualFailError extends Error {
  readonly isManualFail = true
  constructor(cause: Error | string) {
    super(typeof cause === 'string' ? cause : cause.message)
    this.name = 'JobManualFailError'
    if (cause instanceof Error && cause.stack) {
      this.stack = cause.stack
    }
  }
}

export class JobManualReleaseError extends Error {
  readonly releaseDelayMs: number
  readonly countAttempt = true
  constructor(delayMs: number) {
    super(`Job released back to queue${delayMs > 0 ? ` for ${delayMs}ms` : ''}`)
    this.name = 'JobManualReleaseError'
    this.releaseDelayMs = Math.max(0, delayMs)
  }
}

/** Reason of the signal that `DistributedLock.withLock()` aborts when the lock is lost. */
export class LockLostError extends Error {
  constructor(resource: string) {
    super(`Lost the lock for resource ${resource}`)
    this.name = 'LockLostError'
  }
}
