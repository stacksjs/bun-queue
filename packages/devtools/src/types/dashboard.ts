export interface DashboardRateLimitConfig {
  windowMs?: number
  maxAuthFailures?: number
  maxMutations?: number
}

export interface DashboardConfig {
  port?: number
  host?: string
  redis?: RedisConfig
  auth?: AuthConfig
  refreshInterval?: number
  /**
   * Port for a standalone WebSocket server, or `false` to disable WebSockets.
   * When omitted (`undefined`), WebSockets are served on the same HTTP port at `/ws`.
   */
  broadcastPort?: number | false
  /** Pass an existing QueueManager instance to read real queue data */
  queueManager?: any
  /** Pass Queue instances directly (alternative to queueManager) */
  queues?: any[]
  /** Optional sliding-window rate limiting for auth failures and mutating endpoints */
  rateLimit?: DashboardRateLimitConfig
  /**
   * Trust reverse proxy headers (`X-Forwarded-For`, `X-Forwarded-Proto`, `X-Forwarded-Host`).
   * Pass `true` to trust any proxy, or an allowlist of proxy IP addresses. Default: `false`.
   */
  trustProxy?: boolean | string[]
  /** Maximum HTTP request body size in bytes (default: 1 MiB) */
  maxRequestBodySize?: number
}

export interface RedisConfig {
  host?: string
  port?: number
  password?: string
  db?: number
  prefix?: string
}

export interface AuthConfig {
  enabled?: boolean
  username?: string
  password?: string
}

export interface DashboardStats {
  totalQueues: number
  totalJobs: number
  activeJobs: number
  completedJobs: number
  failedJobs: number
  throughputPerMinute: number
  avgLatency: number
  uptime: number
}

export interface DlqJobData {
  id: string
  queue: string
  name: string
  data: Record<string, any>
  failedReason?: string
  attemptsMade: number
  movedAt: string
  originalTimestamp?: string
}

export interface CronScheduleData {
  id: string
  queue: string
  cronExpression: string
  every?: number
  timezone?: string
  paused?: boolean
  nextRun?: string
  lastRun?: string
  runCount?: number
  limit?: number
}

export interface WorkerClusterInfo {
  queue: string
  enabled: boolean
  instanceId?: string
  isLeader?: boolean
  leaderId?: string | null
  instanceCount?: number
  instances?: Array<{
    id: string
    status?: string
    jobsProcessed?: number
    workersAssigned?: number
    maxWorkers?: number
    jobsPerWorker?: number
    lastHeartbeat?: number
  }>
}
