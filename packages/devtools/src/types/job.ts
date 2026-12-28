export interface JobData {
  id: string
  queue: string
  name: string
  status: string
  /** Left out of lists, unless they are requested with it. */
  data?: unknown
  result?: unknown
  error?: string | Record<string, unknown>
  attempts: number
  maxAttempts: number
  createdAt: string
  processedAt?: string
  completedAt?: string
  failedAt?: string
  updatedAt?: string
  duration?: number
  dependencies?: string[]
  stacktrace?: string[]
  progress?: number
  priority?: number
  stalledCount?: number
}

export enum JobStatus {
  WAITING = 'waiting',
  ACTIVE = 'active',
  COMPLETED = 'completed',
  FAILED = 'failed',
  DELAYED = 'delayed',
  PAUSED = 'paused',
  BLOCKED = 'blocked',
}
