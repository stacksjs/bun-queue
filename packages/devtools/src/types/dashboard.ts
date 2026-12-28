export interface DashboardRateLimitConfig {
  windowMs?: number
  maxAuthFailures?: number
  maxMutations?: number
}

export interface DashboardConfig {
  port?: number
  host?: string
  /**
   * Show the queues stored in Redis, whichever processes use them (`serveDashboard` only).
   * Live updates arrive from queues that publish their events, which is the default.
   */
  redis?: RedisConfig
  /** Show made-up queues with running workers, to try out the dashboard (`serveDashboard` only). */
  demo?: boolean
  auth?: AuthConfig
  /** Show everything but refuse every change, and hide the buttons for them. Default: `false`. */
  readOnly?: boolean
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
   * Pass `true` behind a single proxy, or the addresses of all proxies in between. Default: `false`.
   */
  trustProxy?: boolean | string[]
  /**
   * Domains the dashboard may be opened under; `.example.com` includes subdomains and `*` allows any.
   * Addresses, `localhost` and `host` always work. Without a login, other domains are refused, since
   * a website could point its domain at the dashboard to read it. With one, this is only checked if set.
   */
  allowedHosts?: string[]
  /** Maximum HTTP request body size in bytes (default: 1 MiB) */
  maxRequestBodySize?: number
}

export interface RedisConfig {
  /** Connection URL, instead of `host` and `port`. `password` and `db` replace those of the URL. */
  url?: string
  /** Default `127.0.0.1` */
  host?: string
  /** Default `6379` */
  port?: number
  password?: string
  db?: number
  /** Default `queue` */
  prefix?: string
  /** Names of the queues to show. Default: all of them, including ones created later. */
  queues?: string[]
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
  /** Percentage of the recently finished jobs that failed. */
  errorRate: number
  uptime: number
}

export interface DlqJobData {
  id: string
  queue: string
  name: string
  data: unknown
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
