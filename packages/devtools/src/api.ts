import type {
  Batch,
  CronScheduleData,
  DashboardConfig,
  DashboardStats,
  DlqJobData,
  JobData,
  JobDependencyGraph,
  JobGroup,
  MetricsData,
  Queue,
  QueueMetrics,
  WorkerClusterInfo,
} from './types'
import { normalizeHash } from '@stacksjs/bun-queue'
import { JobStatus } from './types'

export type ApiRouteHandler = (req: Request) => Response | Promise<Response>

export interface JobQueryOptions {
  limit?: number
  offset?: number
  q?: string
  includeData?: boolean
}

const defaultConfig: Required<Pick<DashboardConfig, 'port' | 'host' | 'refreshInterval'>> = {
  port: 4400,
  host: '127.0.0.1',
  refreshInterval: 5000,
}

const VALID_JOB_STATUSES = new Set<string>(['all', 'waiting', 'active', 'completed', 'failed', 'delayed', 'paused'])
const VALID_TIME_RANGES = new Set<string>(['24h', '7d', '30d'])
const MAX_PAGE_LIMIT = 100
const HYDRATION_CHUNK_SIZE = 25

export class InvalidRequestError extends Error {
  readonly statusCode: number

  constructor(message: string, statusCode = 400) {
    super(message)
    this.name = 'InvalidRequestError'
    this.statusCode = statusCode
  }
}

export function resolveConfig(config: DashboardConfig): DashboardConfig & typeof defaultConfig {
  return { ...defaultConfig, ...config }
}

// ---------------------------------------------------------------------------
// Queue Resolution — get all Queue instances from config
// ---------------------------------------------------------------------------

export function getQueuesFromConfig(config: DashboardConfig): any[] {
  if (config.queues !== undefined) {
    return config.queues
  }

  if (config.queueManager) {
    const manager = config.queueManager
    const queues: any[] = []
    const activeConns = typeof manager.getActiveConnections === 'function'
      ? manager.getActiveConnections()
      : []

    if (activeConns.length > 0) {
      for (const conn of activeConns) {
        for (const queue of conn.queues.values()) {
          queues.push(queue)
        }
      }
      return queues
    }

    for (const connName of manager.getConnections()) {
      try {
        const conn = manager.connection(connName)
        for (const queue of conn.queues.values()) {
          queues.push(queue)
        }
      }
      catch {
        // connection not initialized yet
      }
    }
    return queues
  }

  return []
}

function hasRealQueues(config: DashboardConfig): boolean {
  return config.queues !== undefined || Boolean(config.queueManager)
}

function findQueue(config: DashboardConfig, queueName: string): any | undefined {
  return getQueuesFromConfig(config).find((q: any) => String(q.name) === queueName)
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function formatTimestamp(ts?: number): string {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return ''
  return new Date(ts).toISOString()
}

function deriveQueueStatus(counts: Record<string, number>, isPaused: boolean): string {
  if (isPaused) return 'paused'
  if ((counts.active || 0) > 0 || (counts.waiting || 0) > 0) return 'active'
  return 'idle'
}

function sumJobCounts(counts: Record<string, number>): number {
  return (counts.waiting || 0)
    + (counts.active || 0)
    + (counts.completed || 0)
    + (counts.failed || 0)
    + (counts.delayed || 0)
    + (counts.paused || 0)
}

function parsePaginationParams(url: URL, defaultLimit = MAX_PAGE_LIMIT): { limit: number, offset: number } {
  const rawLimit = url.searchParams.get('limit')
  const rawOffset = url.searchParams.get('offset')

  let limit = defaultLimit
  if (rawLimit !== null) {
    const parsed = Number.parseInt(rawLimit, 10)
    if (!Number.isInteger(parsed) || parsed < 1) {
      throw new InvalidRequestError('Invalid limit parameter (must be a positive integer)', 400)
    }
    limit = Math.min(parsed, MAX_PAGE_LIMIT)
  }

  let offset = 0
  if (rawOffset !== null) {
    const parsed = Number.parseInt(rawOffset, 10)
    if (!Number.isInteger(parsed) || parsed < 0) {
      throw new InvalidRequestError('Invalid offset parameter (must be a non-negative integer)', 400)
    }
    offset = parsed
  }

  return { limit, offset }
}

function validateIdentifier(value: string, label: string): void {
  if (!value || value.length > 256 || value.includes('..') || /[\r\n\0]/.test(value)) {
    throw new InvalidRequestError(`Invalid ${label}`, 400)
  }
}

async function isQueuePausedFlag(q: any, counts: Record<string, number>): Promise<boolean> {
  if (typeof q.isPaused === 'function') {
    try {
      return Boolean(await q.isPaused())
    }
    catch {
      // fall through
    }
  }
  return (counts.paused || 0) > 0
}

async function hydrateJobsChunked(q: any, ids: string[]): Promise<any[]> {
  const results: any[] = []
  for (let i = 0; i < ids.length; i += HYDRATION_CHUNK_SIZE) {
    const chunk = ids.slice(i, i + HYDRATION_CHUNK_SIZE)
    const hydrated = await Promise.all(chunk.map((id: string) => q.getJob(id).catch(() => null)))
    for (const job of hydrated) {
      if (job) results.push(job)
    }
  }
  return results
}

function mapJobToJobData(job: any, queueName: string, knownStatus?: string, includeData = true): JobData {
  let status: string
  if (knownStatus && knownStatus !== 'all') {
    status = knownStatus
  }
  else if (job.finishedOn && job.failedReason) {
    status = JobStatus.FAILED
  }
  else if (job.finishedOn) {
    status = JobStatus.COMPLETED
  }
  else if (job.processedOn) {
    status = JobStatus.ACTIVE
  }
  else if (job.delay && job.delay > 0 && (!job.timestamp || job.timestamp + job.delay > Date.now())) {
    status = JobStatus.DELAYED
  }
  else {
    status = JobStatus.WAITING
  }

  const duration = (job.finishedOn && job.processedOn)
    ? Math.max(0, job.finishedOn - job.processedOn)
    : undefined

  const priorityRaw = typeof job.opts?.priority === 'number' && Number.isFinite(job.opts.priority)
    ? job.opts.priority
    : undefined

  return {
    id: String(job.id),
    name: String(job.name || queueName),
    queue: queueName,
    status,
    data: includeData
      ? (job.data !== null && typeof job.data === 'object' ? job.data : { value: job.data })
      : {},
    result: includeData ? job.returnvalue : undefined,
    error: job.failedReason,
    attempts: Number(job.attemptsMade || 0),
    maxAttempts: Number(job.opts?.attempts || 1),
    createdAt: formatTimestamp(job.timestamp),
    processedAt: formatTimestamp(job.processedOn),
    completedAt: status === JobStatus.COMPLETED ? formatTimestamp(job.finishedOn) : undefined,
    failedAt: status === JobStatus.FAILED ? formatTimestamp(job.finishedOn) : undefined,
    duration,
    dependencies: Array.isArray(job.dependencies) ? job.dependencies.map(String) : undefined,
    stacktrace: includeData && Array.isArray(job.stacktrace) ? job.stacktrace.map(String) : undefined,
    progress: typeof job.progress === 'number' && Number.isFinite(job.progress) ? job.progress : undefined,
    priority: priorityRaw,
    stalledCount: typeof job.stalledCount === 'number' && Number.isFinite(job.stalledCount) ? job.stalledCount : undefined,
  }
}

function matchesSearchQuery(job: JobData, query: string): boolean {
  const needle = query.toLowerCase()
  return job.id.toLowerCase().includes(needle)
    || job.name.toLowerCase().includes(needle)
    || job.queue.toLowerCase().includes(needle)
    || (typeof job.error === 'string' ? job.error.toLowerCase().includes(needle) : false)
}

// ---------------------------------------------------------------------------
// Real Data Fetch Functions
// ---------------------------------------------------------------------------

async function fetchQueuesReal(config: DashboardConfig): Promise<Queue[]> {
  const queues = getQueuesFromConfig(config)
  return Promise.all(queues.map(async (q: any): Promise<Queue> => {
    const counts = (await q.getJobCounts()) as Record<string, number>
    const total = sumJobCounts(counts)
    const isPaused = await isQueuePausedFlag(q, counts)

    return {
      id: String(q.name),
      name: String(q.name),
      status: deriveQueueStatus(counts, isPaused),
      jobCount: total,
      pendingJobs: (counts.waiting || 0) + (counts.delayed || 0) + (counts.paused || 0),
      activeJobs: counts.active || 0,
      completedJobs: counts.completed || 0,
      failedJobs: counts.failed || 0,
    }
  }))
}

async function fetchQueueMetricsReal(config: DashboardConfig): Promise<QueueMetrics[]> {
  const queues = getQueuesFromConfig(config)
  return Promise.all(queues.map(async (q: any): Promise<QueueMetrics> => {
    const [counts, metrics] = await Promise.all([
      q.getJobCounts() as Promise<Record<string, number>>,
      q.getMetrics(),
    ])
    const isPaused = await isQueuePausedFlag(q, counts)
    const total = (counts.completed || 0) + (counts.failed || 0)
    const computedErrorRate = total > 0 ? ((counts.failed || 0) / total) * 100 : 0
    const errorRate = typeof metrics?.errorRate === 'number' && Number.isFinite(metrics.errorRate)
      ? metrics.errorRate
      : computedErrorRate
    const avgProcessingTime = typeof metrics?.processingTime?.avg === 'number'
      ? Math.round(metrics.processingTime.avg)
      : 0

    return {
      name: String(q.name),
      waiting: counts.waiting || 0,
      active: counts.active || 0,
      completed: counts.completed || 0,
      failed: counts.failed || 0,
      delayed: counts.delayed || 0,
      paused: isPaused,
      throughput: Number(metrics?.processedRate || 0),
      errorRate: Math.round(errorRate * 100) / 100,
      avgProcessingTime,
    }
  }))
}

async function fetchQueueByIdReal(config: DashboardConfig, id: string): Promise<Queue | undefined> {
  const q = findQueue(config, id)
  if (!q) return undefined

  const counts = (await q.getJobCounts()) as Record<string, number>
  const total = sumJobCounts(counts)
  const isPaused = await isQueuePausedFlag(q, counts)

  return {
    id: String(q.name),
    name: String(q.name),
    status: deriveQueueStatus(counts, isPaused),
    jobCount: total,
    pendingJobs: (counts.waiting || 0) + (counts.delayed || 0) + (counts.paused || 0),
    activeJobs: counts.active || 0,
    completedJobs: counts.completed || 0,
    failedJobs: counts.failed || 0,
  }
}

async function fetchJobsRealWithTotal(
  config: DashboardConfig,
  queueFilter?: string,
  statusFilter?: string,
  options: JobQueryOptions = {},
): Promise<{ jobs: JobData[], total: number }> {
  if (statusFilter && !VALID_JOB_STATUSES.has(statusFilter)) {
    throw new InvalidRequestError(`Invalid job status filter: "${statusFilter}"`, 400)
  }

  const queues = getQueuesFromConfig(config)
  const filtered = queueFilter
    ? queues.filter((q: any) => String(q.name) === queueFilter)
    : queues

  if (filtered.length === 0) {
    return { jobs: [], total: 0 }
  }

  const statuses: string[] = (statusFilter && statusFilter !== 'all')
    ? [statusFilter]
    : ['waiting', 'active', 'completed', 'failed', 'delayed', 'paused']

  const limit = Math.min(options.limit ?? MAX_PAGE_LIMIT, MAX_PAGE_LIMIT)
  const offset = Math.max(0, options.offset ?? 0)
  const includeData = options.includeData !== false
  const hasSearch = Boolean(options.q && options.q.trim().length > 0)

  // Fast path: single queue + single status + no search -> exact Redis slice, zero N+1, no 500 ceiling
  if (!hasSearch && filtered.length === 1 && statuses.length === 1) {
    const q = filtered[0]
    const status = statuses[0]
    const counts = (await q.getJobCounts()) as Record<string, number>
    const total = Number(counts[status] || 0)
    if (total === 0 || offset >= total) {
      return { jobs: [], total }
    }
    const rawJobs = await q.getJobs(status as any, offset, offset + limit - 1)
    const mapped = (rawJobs || []).map((j: any) => mapJobToJobData(j, String(q.name), status, includeData))
    return { jobs: mapped, total }
  }

  // Fetch counts across filtered queues in parallel to skip empty status buckets cleanly
  const queueCounts = await Promise.all(
    filtered.map(async (q: any) => ({
      q,
      counts: (await q.getJobCounts().catch(() => ({}))) as Record<string, number>,
    })),
  )

  const exactWindowEnd = offset + limit - 1
  const searchScanCap = 2000

  let totalAcrossBuckets = 0
  const perQueueBatches = await Promise.all(
    queueCounts.map(async ({ q, counts }) => {
      const nonEmptyStatuses = statuses.filter(s => (counts[s] || 0) > 0)
      for (const s of nonEmptyStatuses) {
        totalAcrossBuckets += Number(counts[s] || 0)
      }
      if (nonEmptyStatuses.length === 0) return [] as JobData[]

      const perStatus = await Promise.all(
        nonEmptyStatuses.map(async (status) => {
          try {
            const bucketTotal = Number(counts[status] || 0)
            const endIdx = hasSearch
              ? Math.min(bucketTotal - 1, searchScanCap - 1)
              : Math.min(bucketTotal - 1, exactWindowEnd)
            if (endIdx < 0) return [] as JobData[]
            const jobs = await q.getJobs(status as any, 0, endIdx)
            return (jobs || []).map((j: any) => mapJobToJobData(j, String(q.name), status, includeData))
          }
          catch {
            return [] as JobData[]
          }
        }),
      )
      return perStatus.flat()
    }),
  )

  const seen = new Set<string>()
  const allJobs: JobData[] = []
  for (const job of perQueueBatches.flat()) {
    const dedupKey = `${job.queue}:${job.id}`
    if (seen.has(dedupKey)) continue
    seen.add(dedupKey)
    if (hasSearch && !matchesSearchQuery(job, options.q!)) continue
    allJobs.push(job)
  }

  allJobs.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))
  const total = hasSearch ? allJobs.length : Math.max(totalAcrossBuckets, allJobs.length)
  return {
    jobs: allJobs.slice(offset, offset + limit),
    total,
  }
}

async function fetchJobByIdReal(config: DashboardConfig, id: string, queueName?: string): Promise<JobData | undefined> {
  const queues = queueName
    ? getQueuesFromConfig(config).filter((q: any) => String(q.name) === queueName)
    : getQueuesFromConfig(config)

  const results = await Promise.all(queues.map(async (q: any) => {
    try {
      const job = await q.getJob(id)
      if (!job) return undefined
      let knownStatus: string | undefined
      if (typeof job.getState === 'function') {
        const state = await job.getState().catch(() => null)
        if (state && state !== 'unknown') {
          knownStatus = state === 'dependency-wait' ? JobStatus.WAITING : state
        }
      }
      return mapJobToJobData(job, String(q.name), knownStatus, true)
    }
    catch {
      return undefined
    }
  }))

  return results.find(Boolean)
}

async function buildGroupSummary(
  groupName: string,
  client: any,
  prefix: string,
  queueMap: Map<string, any>,
): Promise<JobGroup | null> {
  const members = (await client.send('SMEMBERS', [`${prefix}:group:${groupName}`])) as string[]
  const memberQueues = (members || []).map(name => queueMap.get(name)).filter(Boolean)

  const countsList = await Promise.all(
    memberQueues.map((q: any) => q.getJobCounts() as Promise<Record<string, number>>),
  )

  let activeJobs = 0
  let waitingJobs = 0
  let completedJobs = 0
  let failedJobs = 0
  for (const counts of countsList) {
    activeJobs += counts.active || 0
    waitingJobs += (counts.waiting || 0) + (counts.delayed || 0) + (counts.paused || 0)
    completedJobs += counts.completed || 0
    failedJobs += counts.failed || 0
  }

  const nowIso = formatTimestamp(Date.now())
  return {
    id: groupName,
    name: groupName,
    jobCount: activeJobs + waitingJobs + completedJobs + failedJobs,
    activeJobs,
    waitingJobs,
    completedJobs,
    failedJobs,
    createdAt: nowIso,
    updatedAt: nowIso,
  }
}

async function fetchJobGroupsReal(config: DashboardConfig): Promise<JobGroup[]> {
  const queues = getQueuesFromConfig(config)
  if (queues.length === 0) return []

  const firstQueue = queues[0]
  const client = firstQueue.redisClient
  const prefix = firstQueue.prefix || 'queue'

  try {
    const groupNames = (await client.send('SMEMBERS', [`${prefix}:groups`])) as string[]
    if (!groupNames || groupNames.length === 0) return []

    const queueMap = new Map<string, any>(queues.map((q: any) => [String(q.name), q]))
    const summaries = await Promise.all(
      groupNames.map(groupName => buildGroupSummary(groupName, client, prefix, queueMap)),
    )
    return summaries.filter((g): g is JobGroup => g !== null)
  }
  catch {
    return []
  }
}

async function fetchJobGroupByIdReal(config: DashboardConfig, groupId: string): Promise<JobGroup | undefined> {
  validateIdentifier(groupId, 'group ID')
  const queues = getQueuesFromConfig(config)
  if (queues.length === 0) return undefined

  const firstQueue = queues[0]
  const client = firstQueue.redisClient
  const prefix = firstQueue.prefix || 'queue'

  try {
    const isMember = await client.send('SISMEMBER', [`${prefix}:groups`, groupId])
    if (Number(isMember) !== 1) return undefined

    const queueMap = new Map<string, any>(queues.map((q: any) => [String(q.name), q]))
    const summary = await buildGroupSummary(groupId, client, prefix, queueMap)
    return summary ?? undefined
  }
  catch {
    return undefined
  }
}

async function fetchGroupJobsReal(config: DashboardConfig, groupId: string, options: JobQueryOptions = {}): Promise<JobData[]> {
  validateIdentifier(groupId, 'group ID')
  const queues = getQueuesFromConfig(config)
  if (queues.length === 0) return []

  const firstQueue = queues[0]
  const client = firstQueue.redisClient
  const prefix = firstQueue.prefix || 'queue'
  const limit = Math.min(options.limit ?? MAX_PAGE_LIMIT, MAX_PAGE_LIMIT)
  const offset = Math.max(0, options.offset ?? 0)
  const includeData = options.includeData !== false

  try {
    const members = (await client.send('SMEMBERS', [`${prefix}:group:${groupId}`])) as string[]
    if (!members || members.length === 0) return []

    const memberSet = new Set(members)
    const groupQueues = queues.filter((q: any) => memberSet.has(String(q.name)))

    const batches = await Promise.all(
      groupQueues.map(async (q: any) => {
        const perStatus = await Promise.all(
          ['waiting', 'active', 'completed', 'failed', 'delayed', 'paused'].map(async (status) => {
            try {
              const list = await q.getJobs(status as any, 0, 49)
              return list.map((j: any) => mapJobToJobData(j, String(q.name), status, includeData))
            }
            catch {
              return [] as JobData[]
            }
          }),
        )
        return perStatus.flat()
      }),
    )

    const all = batches.flat().sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))
    return all.slice(offset, offset + limit)
  }
  catch {
    return []
  }
}

async function parseBatchSummary(q: any, batchId: string): Promise<Batch | null> {
  const [raw, listLen] = await Promise.all([
    q.redisClient.send('HGETALL', [`${q.keyPrefix}:batch:${batchId}`]),
    q.redisClient.send('LLEN', [`${q.keyPrefix}:batch:${batchId}:jobs`]),
  ])
  const data = normalizeHash(raw)
  if (!data) return null

  const totalJobs = Number.parseInt(data.totalJobs || String(Number(listLen) || 0), 10) || 0
  const progress = Number.parseInt(data.progress || '0', 10) || 0
  const status = data.status || 'waiting'
  const processedJobs = status === 'completed' ? totalJobs : Math.round((progress / 100) * totalJobs)
  const pendingJobs = Math.max(0, totalJobs - processedJobs)
  const failedJobs = status === 'failed' ? Math.max(1, totalJobs - processedJobs) : 0

  return {
    id: batchId,
    name: data.name || batchId,
    totalJobs,
    pendingJobs,
    processedJobs,
    failedJobs,
    progress,
    status,
    createdAt: formatTimestamp(Number.parseInt(data.timestamp || '0', 10) || undefined),
    startedAt: data.processingAt ? formatTimestamp(Number.parseInt(data.processingAt, 10)) : undefined,
    finishedAt: data.finishedAt ? formatTimestamp(Number.parseInt(data.finishedAt, 10)) : undefined,
  }
}

async function fetchBatchesReal(config: DashboardConfig): Promise<Batch[]> {
  const queues = getQueuesFromConfig(config)
  const perQueue = await Promise.all(queues.map(async (q: any) => {
    try {
      const batchIds = (await q.redisClient.send('SMEMBERS', [`${q.keyPrefix}:batches`])) as string[]
      if (!batchIds || batchIds.length === 0) return [] as Batch[]

      const parsed = await Promise.all(batchIds.map(id => parseBatchSummary(q, id)))
      return parsed.filter((b): b is Batch => b !== null)
    }
    catch {
      return [] as Batch[]
    }
  }))

  return perQueue.flat()
}

async function fetchBatchByIdReal(config: DashboardConfig, batchId: string): Promise<Batch | undefined> {
  validateIdentifier(batchId, 'batch ID')
  const queues = getQueuesFromConfig(config)
  const results = await Promise.all(queues.map(async (q: any) => {
    try {
      return await parseBatchSummary(q, batchId)
    }
    catch {
      return null
    }
  }))
  return results.find((b): b is Batch => b !== null)
}

async function fetchBatchJobsReal(config: DashboardConfig, batchId: string, options: JobQueryOptions = {}): Promise<JobData[]> {
  validateIdentifier(batchId, 'batch ID')
  const queues = getQueuesFromConfig(config)
  const limit = Math.min(options.limit ?? MAX_PAGE_LIMIT, MAX_PAGE_LIMIT)
  const offset = Math.max(0, options.offset ?? 0)
  const includeData = options.includeData !== false

  for (const q of queues) {
    try {
      const jobIds = (await q.redisClient.send('LRANGE', [
        `${q.keyPrefix}:batch:${batchId}:jobs`,
        String(offset),
        String(offset + limit - 1),
      ])) as string[]
      if (jobIds && jobIds.length > 0) {
        const hydrated = await hydrateJobsChunked(q, jobIds)
        return hydrated.map((j: any) => mapJobToJobData(j, String(q.name), undefined, includeData))
      }
    }
    catch {
      // try next queue
    }
  }
  return []
}

async function fetchDashboardStatsReal(config: DashboardConfig): Promise<DashboardStats> {
  const queues = getQueuesFromConfig(config)
  const perQueue = await Promise.all(queues.map(async (q: any) => {
    const [counts, metrics] = await Promise.all([
      q.getJobCounts() as Promise<Record<string, number>>,
      q.getMetrics(),
    ])
    return { counts, metrics }
  }))

  let totalJobs = 0
  let activeJobs = 0
  let completedJobs = 0
  let failedJobs = 0
  let totalQueues = 0
  let totalThroughput = 0
  let latencySum = 0
  let latencyCount = 0

  for (const { counts, metrics } of perQueue) {
    totalJobs += sumJobCounts(counts)
    activeJobs += counts.active || 0
    completedJobs += counts.completed || 0
    failedJobs += counts.failed || 0
    if ((counts.active || 0) > 0 || (counts.waiting || 0) > 0) totalQueues += 1
    if (metrics?.processedRate) totalThroughput += Number(metrics.processedRate)
    if (metrics?.processingTime?.count && metrics.processingTime.count > 0) {
      latencySum += metrics.processingTime.avg * metrics.processingTime.count
      latencyCount += metrics.processingTime.count
    }
  }

  return {
    totalQueues,
    totalJobs,
    activeJobs,
    completedJobs,
    failedJobs,
    throughputPerMinute: Math.round(totalThroughput),
    avgLatency: latencyCount > 0 ? Math.round(latencySum / latencyCount) : 0,
    uptime: Math.floor(process.uptime()),
  }
}

async function fetchMetricsReal(config: DashboardConfig, timeRange: string, queueFilter?: string): Promise<MetricsData> {
  if (!VALID_TIME_RANGES.has(timeRange)) {
    throw new InvalidRequestError(`Invalid timeRange "${timeRange}". Expected 24h, 7d, or 30d`, 400)
  }

  const queues = getQueuesFromConfig(config)
  const targetQueues = queueFilter
    ? queues.filter((q: any) => String(q.name) === queueFilter)
    : queues

  const dataPoints = timeRange === '24h' ? 24 : timeRange === '7d' ? 7 : 30

  const aggregatedCompleted = new Array<number>(dataPoints).fill(0)
  const aggregatedFailed = new Array<number>(dataPoints).fill(0)
  const latencySums = new Array<number>(dataPoints).fill(0)
  const latencyCounts = new Array<number>(dataPoints).fill(0)

  const metricsList = await Promise.all(targetQueues.map((q: any) => q.getMetrics()))

  for (const metrics of metricsList) {
    if (!metrics) continue

    const completedSeries: number[] = Array.isArray(metrics.completedDelta) && metrics.completedDelta.length > 0
      ? metrics.completedDelta
      : (metrics.completed as number[]) || []
    const failedSeries: number[] = Array.isArray(metrics.failedDelta) && metrics.failedDelta.length > 0
      ? metrics.failedDelta
      : (metrics.failed as number[]) || []
    const latencySeries: number[] = Array.isArray(metrics.avgLatencyHistory)
      ? metrics.avgLatencyHistory
      : []

    // Metrics stores newest-first; reverse to chronological (oldest-first)
    const completedChrono = [...completedSeries].reverse().slice(-dataPoints)
    const failedChrono = [...failedSeries].reverse().slice(-dataPoints)
    const latencyChrono = [...latencySeries].reverse().slice(-dataPoints)

    const cOffset = dataPoints - completedChrono.length
    for (let i = 0; i < completedChrono.length; i++) {
      aggregatedCompleted[cOffset + i] += Number(completedChrono[i] || 0)
    }

    const fOffset = dataPoints - failedChrono.length
    for (let i = 0; i < failedChrono.length; i++) {
      aggregatedFailed[fOffset + i] += Number(failedChrono[i] || 0)
    }

    const lOffset = dataPoints - latencyChrono.length
    for (let i = 0; i < latencyChrono.length; i++) {
      const val = Number(latencyChrono[i] || 0)
      if (val > 0) {
        latencySums[lOffset + i] += val
        latencyCounts[lOffset + i] += 1
      }
    }
  }

  const timestamps: string[] = []
  const now = new Date()
  for (let i = dataPoints - 1; i >= 0; i--) {
    const date = new Date(now.getTime())
    if (timeRange === '24h') {
      date.setHours(now.getHours() - i)
      timestamps.push(date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))
    }
    else {
      date.setDate(now.getDate() - i)
      timestamps.push(date.toLocaleDateString([], { month: 'short', day: 'numeric' }))
    }
  }

  const latency = latencySums.map((sum, i) => (latencyCounts[i] > 0 ? Math.round(sum / latencyCounts[i]) : 0))
  const errorRate = aggregatedFailed.map((f, i) => {
    const total = aggregatedCompleted[i] + f
    return total > 0 ? Math.round((f / total) * 10000) / 100 : 0
  })

  return {
    throughput: aggregatedCompleted,
    latency,
    errorRate,
    timestamps,
  }
}

// ---------------------------------------------------------------------------
// Operational Actions (Queue, Job, Bulk, DLQ, Cron, Workers)
// ---------------------------------------------------------------------------

/** Retry a failed job. Throws a 409 `InvalidRequestError` when the job is not failed. */
export async function retryJobById(config: DashboardConfig, id: string, queueName?: string): Promise<boolean> {
  if (!hasRealQueues(config)) {
    return mockJobs.some(j => j.id === id && (!queueName || j.queue === queueName))
  }

  const queues = queueName
    ? getQueuesFromConfig(config).filter((q: any) => String(q.name) === queueName)
    : getQueuesFromConfig(config)

  // Parallel lookup across queues instead of sequential N-queue scan
  const matches = await Promise.all(
    queues.map(async (q: any) => {
      try {
        const job = await q.getJob(id)
        return job ? q : null
      }
      catch {
        return null
      }
    }),
  )
  const owner = matches.find(Boolean)
  if (!owner) return false
  if (!(await owner.retryJob(id))) {
    throw new InvalidRequestError(`Job ${id} is not failed, so it cannot be retried`, 409)
  }
  return true
}

/** Delete a job. Throws a 409 `InvalidRequestError` while the job is running. */
export async function deleteJobById(config: DashboardConfig, id: string, queueName?: string): Promise<boolean> {
  if (!hasRealQueues(config)) {
    return mockJobs.some(j => j.id === id && (!queueName || j.queue === queueName))
  }

  const queues = queueName
    ? getQueuesFromConfig(config).filter((q: any) => String(q.name) === queueName)
    : getQueuesFromConfig(config)

  const matches = await Promise.all(
    queues.map(async (q: any) => {
      try {
        const job = await q.getJob(id)
        return job ? q : null
      }
      catch {
        return null
      }
    }),
  )
  const owner = matches.find(Boolean)
  if (!owner) return false
  const state = await (await owner.getJob(id))?.getState()
  if (state === 'active') {
    throw new InvalidRequestError(`Job ${id} is running, so it cannot be deleted`, 409)
  }
  await owner.removeJob(id)
  return true
}

export async function fetchJobLogs(
  config: DashboardConfig,
  id: string,
  queueName?: string,
): Promise<{ id: string, queue: string, logs: string[] } | null> {
  if (!hasRealQueues(config)) {
    const found = mockJobs.find(j => j.id === id && (!queueName || j.queue === queueName))
    return found ? { id: found.id, queue: found.queue, logs: [] } : null
  }

  const queues = queueName
    ? getQueuesFromConfig(config).filter((q: any) => String(q.name) === queueName)
    : getQueuesFromConfig(config)

  const matches = await Promise.all(
    queues.map(async (q: any) => {
      try {
        const job = await q.getJob(id)
        if (!job) return null
        const logs = typeof job.getLogs === 'function' ? await job.getLogs() : []
        return { id: String(job.id), queue: String(q.name), logs: Array.isArray(logs) ? logs.map(String) : [] }
      }
      catch {
        return null
      }
    }),
  )
  return matches.find(Boolean) ?? null
}

export async function updateJobData(
  config: DashboardConfig,
  id: string,
  data: unknown,
  queueName?: string,
): Promise<JobData | null> {
  if (!hasRealQueues(config)) {
    const found = mockJobs.find(j => j.id === id && (!queueName || j.queue === queueName))
    if (!found) return null
    return {
      ...found,
      data: data !== null && typeof data === 'object' ? (data as Record<string, unknown>) : { value: data },
    }
  }

  const queues = queueName
    ? getQueuesFromConfig(config).filter((q: any) => String(q.name) === queueName)
    : getQueuesFromConfig(config)

  const matches = await Promise.all(
    queues.map(async (q: any) => {
      try {
        const job = await q.getJob(id)
        return job ? { q, job } : null
      }
      catch {
        return null
      }
    }),
  )
  const found = matches.find(Boolean)
  if (!found) return null

  if (typeof found.job.updateData === 'function') {
    const ok = await found.job.updateData(data)
    if (!ok) return null
  }
  else if (typeof found.job.update === 'function') {
    await found.job.update(data)
  }
  const refreshed = await found.q.getJob(id)
  if (!refreshed) return null
  let knownStatus: string | undefined
  if (typeof refreshed.getState === 'function') {
    const state = await refreshed.getState().catch(() => null)
    if (state && state !== 'unknown') {
      knownStatus = state === 'dependency-wait' ? JobStatus.WAITING : state
    }
  }
  return mapJobToJobData(refreshed, String(found.q.name), knownStatus, true)
}

/** Retry many jobs. Jobs that exist but are not failed are reported as `skipped`. */
export async function bulkRetryJobs(
  config: DashboardConfig,
  items: Array<{ id: string, queue?: string }>,
): Promise<{ retried: string[], skipped: string[], failed: string[] }> {
  const retried: string[] = []
  const skipped: string[] = []
  const failed: string[] = []
  const bounded = items.slice(0, MAX_PAGE_LIMIT)

  await Promise.all(bounded.map(async (item) => {
    try {
      const ok = await retryJobById(config, String(item.id), item.queue ? String(item.queue) : undefined)
      if (ok) retried.push(String(item.id))
      else failed.push(String(item.id))
    }
    catch (err) {
      if (err instanceof InvalidRequestError) skipped.push(String(item.id))
      else failed.push(String(item.id))
    }
  }))

  return { retried, skipped, failed }
}

/** Delete many jobs. Jobs that are running are reported as `skipped`. */
export async function bulkDeleteJobs(
  config: DashboardConfig,
  items: Array<{ id: string, queue?: string }>,
): Promise<{ deleted: string[], skipped: string[], failed: string[] }> {
  const deleted: string[] = []
  const skipped: string[] = []
  const failed: string[] = []
  const bounded = items.slice(0, MAX_PAGE_LIMIT)

  await Promise.all(bounded.map(async (item) => {
    try {
      const ok = await deleteJobById(config, String(item.id), item.queue ? String(item.queue) : undefined)
      if (ok) deleted.push(String(item.id))
      else failed.push(String(item.id))
    }
    catch (err) {
      if (err instanceof InvalidRequestError) skipped.push(String(item.id))
      else failed.push(String(item.id))
    }
  }))

  return { deleted, skipped, failed }
}

export async function pauseQueueById(config: DashboardConfig, id: string): Promise<boolean> {
  if (!hasRealQueues(config)) {
    return mockQueues.some(q => q.id === id || q.name === id)
  }
  const q = findQueue(config, id)
  if (!q) return false
  await q.pause()
  return true
}

export async function resumeQueueById(config: DashboardConfig, id: string): Promise<boolean> {
  if (!hasRealQueues(config)) {
    return mockQueues.some(q => q.id === id || q.name === id)
  }
  const q = findQueue(config, id)
  if (!q) return false
  await q.resume()
  return true
}

export async function emptyQueueById(config: DashboardConfig, id: string): Promise<boolean> {
  if (!hasRealQueues(config)) {
    return mockQueues.some(q => q.id === id || q.name === id)
  }
  const q = findQueue(config, id)
  if (!q) return false
  await q.empty()
  return true
}

export async function cleanQueueById(
  config: DashboardConfig,
  id: string,
  graceMs = 0,
  status: 'completed' | 'failed' | 'delayed' | 'waiting' = 'completed',
): Promise<{ cleaned: number } | null> {
  if (!hasRealQueues(config)) {
    const exists = mockQueues.some(q => q.id === id || q.name === id)
    return exists ? { cleaned: 0 } : null
  }
  const q = findQueue(config, id)
  if (!q) return null

  const safeGrace = Math.max(0, Number.isFinite(graceMs) ? graceMs : 0)
  const cutoff = Date.now() - safeGrace
  const batchLimit = 200
  let cleaned = 0
  let cursor = 0

  while (true) {
    const jobs = await q.getJobs(status as any, cursor, cursor + batchLimit - 1)
    if (!jobs || jobs.length === 0) break

    const toDelete: string[] = []
    for (const job of jobs) {
      const ts = job.finishedOn || job.timestamp || 0
      if (safeGrace === 0 || ts <= cutoff) {
        toDelete.push(String(job.id))
      }
    }

    if (toDelete.length > 0) {
      if (typeof q.bulkRemove === 'function') {
        await q.bulkRemove(toDelete)
      }
      else {
        const chunkSize = 50
        for (let i = 0; i < toDelete.length; i += chunkSize) {
          await Promise.all(toDelete.slice(i, i + chunkSize).map(jobId => q.removeJob(jobId)))
        }
      }
      cleaned += toDelete.length
      // Advance cursor only by kept items since deleted items shifted out
      cursor += jobs.length - toDelete.length
    }
    else {
      cursor += jobs.length
    }

    if (jobs.length < batchLimit) break
  }

  return { cleaned }
}

export async function addJobToQueue(
  config: DashboardConfig,
  id: string,
  payload: { name?: string, data: unknown, opts?: Record<string, any> },
): Promise<JobData | null> {
  if (!hasRealQueues(config)) {
    const target = mockQueues.find(q => q.id === id || q.name === id)
    if (!target) return null
    return {
      id: `job_${Date.now()}`,
      name: payload.name || target.name,
      queue: target.name,
      status: JobStatus.WAITING,
      data: payload.data && typeof payload.data === 'object' ? (payload.data as Record<string, any>) : { value: payload.data },
      attempts: 0,
      maxAttempts: Number(payload.opts?.attempts || 3),
      createdAt: formatTimestamp(Date.now()),
    }
  }

  const q = findQueue(config, id)
  if (!q) return null

  const safeOpts: Record<string, any> = {}
  if (payload.opts && typeof payload.opts === 'object') {
    if (typeof payload.opts.delay === 'number' && payload.opts.delay >= 0) safeOpts.delay = payload.opts.delay
    if (typeof payload.opts.attempts === 'number' && payload.opts.attempts >= 1) safeOpts.attempts = Math.min(payload.opts.attempts, 100)
    if (typeof payload.opts.priority === 'number' && Number.isFinite(payload.opts.priority)) safeOpts.priority = payload.opts.priority
    if (typeof payload.opts.timeout === 'number' && payload.opts.timeout > 0) safeOpts.timeout = payload.opts.timeout
    if (typeof payload.opts.jobId === 'string' && payload.opts.jobId.trim()) safeOpts.jobId = payload.opts.jobId.trim()
  }

  const job = await q.add(payload.data ?? {}, safeOpts)
  return mapJobToJobData(job, String(q.name), safeOpts.delay ? JobStatus.DELAYED : JobStatus.WAITING, true)
}

export async function fetchDlqJobsWithTotal(
  config: DashboardConfig,
  queueId?: string,
  limit: number = MAX_PAGE_LIMIT,
  offset: number = 0,
): Promise<{ jobs: DlqJobData[], total: number }> {
  if (!hasRealQueues(config)) {
    return { jobs: [], total: 0 }
  }

  const queues = queueId
    ? getQueuesFromConfig(config).filter((q: any) => String(q.name) === queueId)
    : getQueuesFromConfig(config)

  if (queues.length === 0) {
    return { jobs: [], total: 0 }
  }

  const boundedLimit = Math.min(Math.max(1, limit), MAX_PAGE_LIMIT)
  const boundedOffset = Math.max(0, offset)

  const mapDlqJob = (job: any, qName: string): DlqJobData => ({
    id: String(job.id),
    queue: qName,
    name: String(job.name || qName),
    data: job.data && typeof job.data === 'object' ? job.data : { value: job.data },
    failedReason: job.failedReason,
    attemptsMade: Number(job.attemptsMade || 0),
    movedAt: formatTimestamp(job.finishedOn || job.timestamp),
    originalTimestamp: formatTimestamp(job.timestamp),
  })

  // Compute exact counts per queue first so multi-queue offsets slice accurately without skipping queue N
  const counts = await Promise.all(queues.map(async (q: any) => {
    try {
      if (typeof q.getDeadLetterQueue === 'function') {
        return Number(await q.getDeadLetterQueue().count()) || 0
      }
      return Number(await q.redisClient.send('LLEN', [`${q.keyPrefix}:dlq:-dead-letter:list`])) || 0
    }
    catch {
      return 0
    }
  }))

  const total = counts.reduce((sum, n) => sum + n, 0)
  if (total === 0 || boundedOffset >= total) {
    return { jobs: [], total }
  }

  let skipRemaining = boundedOffset
  let needRemaining = boundedLimit
  const slices: Array<{ q: any, start: number, end: number }> = []

  for (let i = 0; i < queues.length && needRemaining > 0; i++) {
    const count = counts[i]
    if (count === 0) continue
    if (skipRemaining >= count) {
      skipRemaining -= count
      continue
    }
    const start = skipRemaining
    const take = Math.min(needRemaining, count - start)
    slices.push({ q: queues[i], start, end: start + take - 1 })
    skipRemaining = 0
    needRemaining -= take
  }

  const perSlice = await Promise.all(slices.map(async ({ q, start, end }) => {
    try {
      const jobs = await q.getDeadLetterJobs(start, end)
      return (jobs || []).map((job: any) => mapDlqJob(job, String(q.name)))
    }
    catch {
      return [] as DlqJobData[]
    }
  }))

  return { jobs: perSlice.flat(), total }
}

export async function fetchDlqJobs(
  config: DashboardConfig,
  queueId?: string,
  limit: number = MAX_PAGE_LIMIT,
  offset: number = 0,
): Promise<DlqJobData[]> {
  const { jobs } = await fetchDlqJobsWithTotal(config, queueId, limit, offset)
  return jobs
}

export async function republishDlqJob(config: DashboardConfig, queueId: string, jobId: string): Promise<boolean> {
  if (!hasRealQueues(config)) return false
  const q = findQueue(config, queueId)
  if (!q || typeof q.republishDeadLetterJob !== 'function') return false
  const republished = await q.republishDeadLetterJob(jobId, { resetRetries: true })
  return Boolean(republished)
}

export async function removeDlqJob(config: DashboardConfig, queueId: string, jobId: string): Promise<boolean> {
  if (!hasRealQueues(config)) return false
  const q = findQueue(config, queueId)
  if (!q || typeof q.removeDeadLetterJob !== 'function') return false
  return Boolean(await q.removeDeadLetterJob(jobId))
}

export async function clearDlq(config: DashboardConfig, queueId: string): Promise<boolean> {
  if (!hasRealQueues(config)) return false
  const q = findQueue(config, queueId)
  if (!q || typeof q.clearDeadLetterQueue !== 'function') return false
  await q.clearDeadLetterQueue()
  return true
}

function resolveQueueCronScheduler(q: any): any {
  if (typeof q.getCronScheduler === 'function') {
    return q.getCronScheduler()
  }
  return q.cronScheduler
}

export async function fetchCronSchedules(config: DashboardConfig): Promise<CronScheduleData[]> {
  if (!hasRealQueues(config)) {
    return []
  }

  const queues = getQueuesFromConfig(config)
  const perQueue = await Promise.all(queues.map(async (q: any) => {
    try {
      const scheduler = resolveQueueCronScheduler(q)
      if (typeof scheduler?.listSchedules === 'function') {
        const list = await scheduler.listSchedules()
        return list.map((s: any): CronScheduleData => {
          const nextRunTs = typeof s.nextRunAt === 'number' ? s.nextRunAt : s.nextRun
          const runCount = typeof s.count === 'number'
            ? s.count
            : typeof s.runCount === 'number'
              ? s.runCount
              : undefined
          return {
            id: String(s.id),
            queue: String(q.name),
            cronExpression: String(s.cronExpression || (s.every ? `every ${s.every}ms` : '')),
            every: typeof s.every === 'number' ? s.every : undefined,
            timezone: s.timezone,
            paused: Boolean(s.paused),
            nextRun: nextRunTs ? formatTimestamp(nextRunTs) : undefined,
            lastRun: s.lastRun ? formatTimestamp(s.lastRun) : undefined,
            runCount,
            limit: typeof s.limit === 'number' ? s.limit : undefined,
          }
        })
      }
      // Fallback: read directly from Redis cron set (reading real nextRunAt/count fields)
      const ids = (await q.redisClient.send('SMEMBERS', [`${q.keyPrefix}:cron:schedules`])) as string[]
      if (!ids || ids.length === 0) return [] as CronScheduleData[]
      const items = await Promise.all(ids.map(async (id: string) => {
        const raw = await q.redisClient.send('HGETALL', [`${q.keyPrefix}:cron:${id}`])
        const data = normalizeHash(raw)
        if (!data || (!data.cronExpression && !data.every)) return null
        const rawNext = data.nextRunAt || data.nextRun
        const rawCount = data.count || data.runCount
        return {
          id,
          queue: String(q.name),
          cronExpression: data.cronExpression || `every ${data.every}ms`,
          every: data.every ? Number.parseInt(data.every, 10) : undefined,
          timezone: data.timezone || undefined,
          paused: data.paused === '1',
          nextRun: rawNext ? formatTimestamp(Number.parseInt(rawNext, 10)) : undefined,
          lastRun: data.lastRun ? formatTimestamp(Number.parseInt(data.lastRun, 10)) : undefined,
          runCount: rawCount ? Number.parseInt(rawCount, 10) : undefined,
          limit: data.limit ? Number.parseInt(data.limit, 10) : undefined,
        } satisfies CronScheduleData
      }))
      return items.filter(Boolean) as CronScheduleData[]
    }
    catch {
      return [] as CronScheduleData[]
    }
  }))

  return perQueue.flat()
}

export async function deleteCronSchedule(config: DashboardConfig, queueId: string, scheduleId: string): Promise<boolean> {
  if (!hasRealQueues(config)) return false
  const q = findQueue(config, queueId)
  if (!q) return false
  if (typeof q.unscheduleCron === 'function') {
    return Boolean(await q.unscheduleCron(scheduleId))
  }
  const scheduler = resolveQueueCronScheduler(q)
  if (typeof scheduler?.unschedule === 'function') {
    return Boolean(await scheduler.unschedule(scheduleId))
  }
  return false
}

export async function pauseCronSchedule(config: DashboardConfig, queueId: string, scheduleId: string): Promise<boolean> {
  if (!hasRealQueues(config)) return false
  const q = findQueue(config, queueId)
  const scheduler = q ? resolveQueueCronScheduler(q) : null
  if (!scheduler || typeof scheduler.pauseSchedule !== 'function') return false
  return Boolean(await scheduler.pauseSchedule(scheduleId))
}

export async function resumeCronSchedule(config: DashboardConfig, queueId: string, scheduleId: string): Promise<boolean> {
  if (!hasRealQueues(config)) return false
  const q = findQueue(config, queueId)
  const scheduler = q ? resolveQueueCronScheduler(q) : null
  if (!scheduler || typeof scheduler.resumeSchedule !== 'function') return false
  return Boolean(await scheduler.resumeSchedule(scheduleId))
}

export async function triggerCronSchedule(
  config: DashboardConfig,
  queueId: string,
  scheduleId: string,
): Promise<{ triggered: boolean, queue: string, id: string, jobId: string } | null> {
  if (!hasRealQueues(config)) return null
  const q = findQueue(config, queueId)
  const scheduler = q ? resolveQueueCronScheduler(q) : null
  if (!scheduler || typeof scheduler.triggerNow !== 'function') return null
  const jobId = await scheduler.triggerNow(scheduleId)
  if (!jobId) return null
  return { triggered: true, queue: queueId, id: scheduleId, jobId }
}

export async function fetchWorkersInfo(config: DashboardConfig): Promise<WorkerClusterInfo[]> {
  if (!hasRealQueues(config)) {
    return mockQueues.map(q => ({
      queue: q.name,
      enabled: false,
      instanceCount: q.activeJobs > 0 ? 1 : 0,
    }))
  }

  const queues = getQueuesFromConfig(config)
  return Promise.all(queues.map(async (q: any): Promise<WorkerClusterInfo> => {
    try {
      if (typeof q.getClusterInfo === 'function') {
        const info = await q.getClusterInfo()
        if (info && typeof info === 'object') {
          // Support legacy/mock object shape `{ enabled, instances: [...] }`
          if ('enabled' in info && typeof info.enabled === 'boolean') {
            return {
              queue: String(q.name),
              enabled: Boolean(info.enabled),
              instanceId: info.instanceId,
              isLeader: info.isLeader,
              leaderId: info.leaderId,
              instanceCount: info.instanceCount,
              instances: info.instances,
            }
          }
          // Real Queue.getClusterInfo() shape: Record<string, InstanceInfo>
          const entries = Object.values(info as Record<string, any>).filter(Boolean)
          const instances = entries.map((inst: any) => ({
            id: String(inst.id),
            status: 'active',
            workersAssigned: typeof inst.workersAssigned === 'number' ? inst.workersAssigned : undefined,
            maxWorkers: typeof inst.maxWorkers === 'number' ? inst.maxWorkers : undefined,
            jobsPerWorker: typeof inst.jobsPerWorker === 'number' ? inst.jobsPerWorker : undefined,
            lastHeartbeat: typeof inst.lastHeartbeat === 'number' ? inst.lastHeartbeat : undefined,
          }))
          const isLeader = typeof q.isLeader === 'function' ? Boolean(q.isLeader()) : undefined
          const leaderId = typeof q.getLeaderId === 'function'
            ? await q.getLeaderId().catch(() => null)
            : null
          return {
            queue: String(q.name),
            enabled: true,
            instanceId: typeof q.instanceId === 'string' ? q.instanceId : undefined,
            isLeader,
            leaderId,
            instanceCount: instances.length,
            instances,
          }
        }
      }
    }
    catch {
      // fall through
    }
    return {
      queue: String(q.name),
      enabled: false,
      instanceCount: 0,
    }
  }))
}

export interface HealthCheckResult {
  status: 'ok' | 'degraded'
  uptime: number
  timestamp: string
  queues: { total: number, reachable: number }
}

export async function fetchHealthCheck(config: DashboardConfig): Promise<HealthCheckResult> {
  const queues = getQueuesFromConfig(config)
  if (!hasRealQueues(config) || queues.length === 0) {
    return {
      status: 'ok',
      uptime: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
      queues: { total: queues.length, reachable: queues.length },
    }
  }

  const results = await Promise.all(queues.map(async (q: any) => {
    try {
      if (typeof q.ping === 'function') {
        return Boolean(await Promise.race([
          q.ping(),
          new Promise<boolean>(resolve => setTimeout(() => resolve(false), 2000)),
        ]))
      }
      return true
    }
    catch {
      return false
    }
  }))

  const reachable = results.filter(Boolean).length
  return {
    status: reachable === queues.length ? 'ok' : 'degraded',
    uptime: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
    queues: { total: queues.length, reachable },
  }
}

function escapePromLabel(val: string): string {
  return val.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')
}

export async function fetchPrometheusMetrics(config: DashboardConfig, metricPrefix = 'bun_queue'): Promise<string> {
  const queues = getQueuesFromConfig(config)
  if (!hasRealQueues(config) || queues.length === 0) {
    return `# HELP ${metricPrefix}_queues_total Total registered queues.\n# TYPE ${metricPrefix}_queues_total gauge\n${metricPrefix}_queues_total 0\n`
  }

  const perQueueBlocks = await Promise.all(queues.map(async (q: any) => {
    try {
      const collector = typeof q.getMetricsCollector === 'function' ? q.getMetricsCollector() : null
      if (collector && typeof collector.toPrometheus === 'function') {
        return await collector.toPrometheus(metricPrefix)
      }
      const counts = (await q.getJobCounts()) as Record<string, number>
      const qLabel = `queue="${escapePromLabel(String(q.name))}"`
      return [
        `${metricPrefix}_jobs_waiting{${qLabel}} ${counts.waiting || 0}`,
        `${metricPrefix}_jobs_active{${qLabel}} ${counts.active || 0}`,
        `${metricPrefix}_jobs_delayed{${qLabel}} ${counts.delayed || 0}`,
        `${metricPrefix}_jobs_completed_total{${qLabel}} ${counts.completed || 0}`,
        `${metricPrefix}_jobs_failed_total{${qLabel}} ${counts.failed || 0}`,
      ].join('\n')
    }
    catch {
      return ''
    }
  }))

  const nonEmpty = perQueueBlocks.map(b => b.trim()).filter(Boolean)
  // Deduplicate # HELP and # TYPE header lines across queues for clean Prometheus exposition
  const seenHeaders = new Set<string>()
  const outputLines: string[] = []
  for (const block of nonEmpty) {
    for (const line of block.split('\n')) {
      if (line.startsWith('# HELP ') || line.startsWith('# TYPE ')) {
        if (seenHeaders.has(line)) continue
        seenHeaders.add(line)
      }
      outputLines.push(line)
    }
  }
  return `${outputLines.join('\n')}\n`
}

// ---------------------------------------------------------------------------
// Mock Data Fallback (only when neither `queues` nor `queueManager` is passed)
// ---------------------------------------------------------------------------

const mockQueues: Queue[] = [
  { id: 'queue_email', name: 'Email Queue', status: 'active', jobCount: 254, pendingJobs: 48, activeJobs: 6, completedJobs: 197, failedJobs: 3 },
  { id: 'queue_image', name: 'Image Processing', status: 'active', jobCount: 178, pendingJobs: 32, activeJobs: 8, completedJobs: 135, failedJobs: 3 },
  { id: 'queue_data', name: 'Data Import', status: 'paused', jobCount: 87, pendingJobs: 42, activeJobs: 0, completedJobs: 43, failedJobs: 2 },
  { id: 'queue_report', name: 'Report Generation', status: 'active', jobCount: 112, pendingJobs: 15, activeJobs: 2, completedJobs: 92, failedJobs: 3 },
  { id: 'queue_notification', name: 'Push Notifications', status: 'active', jobCount: 329, pendingJobs: 24, activeJobs: 5, completedJobs: 300, failedJobs: 0 },
  { id: 'queue_backup', name: 'Database Backup', status: 'active', jobCount: 42, pendingJobs: 0, activeJobs: 1, completedJobs: 41, failedJobs: 0 },
  { id: 'queue_analytics', name: 'Analytics Processing', status: 'stopped', jobCount: 56, pendingJobs: 56, activeJobs: 0, completedJobs: 0, failedJobs: 0 },
]

const mockJobs: JobData[] = [
  { id: 'job_1a2b3c', name: 'Send Welcome Email', status: JobStatus.COMPLETED, queue: 'Email Queue', createdAt: '2026-01-15T09:15:22.000Z', processedAt: '2026-01-15T09:15:30.000Z', completedAt: '2026-01-15T09:15:45.000Z', data: { recipient: 'john.doe@example.com', template: 'welcome_template' }, attempts: 1, maxAttempts: 3, duration: 23000 },
  { id: 'job_2b3c4d', name: 'Send Password Reset', status: JobStatus.ACTIVE, queue: 'Email Queue', createdAt: '2026-01-15T11:42:10.000Z', processedAt: '2026-01-15T11:42:15.000Z', data: { recipient: 'sarah.smith@example.com', template: 'password_reset' }, attempts: 1, maxAttempts: 3 },
  { id: 'job_3c4d5e', name: 'Process Profile Picture', status: JobStatus.ACTIVE, queue: 'Image Processing', createdAt: '2026-01-15T10:30:00.000Z', processedAt: '2026-01-15T10:30:12.000Z', data: { user_id: 'user_789', file_size: '2.4MB' }, attempts: 1, maxAttempts: 3 },
  { id: 'job_4d5e6f', name: 'Process Product Images', status: JobStatus.WAITING, queue: 'Image Processing', createdAt: '2026-01-15T11:05:30.000Z', data: { product_id: 'prod_456', image_count: 5 }, attempts: 0, maxAttempts: 3 },
  { id: 'job_5e6f7g', name: 'Import Customer Data', status: JobStatus.WAITING, queue: 'Data Import', createdAt: '2026-01-15T11:45:00.000Z', data: { source: 'CSV Upload', records: 1250 }, attempts: 0, maxAttempts: 3 },
  { id: 'job_6f7g8h', name: 'Generate Monthly Report', status: JobStatus.FAILED, queue: 'Report Generation', createdAt: '2026-01-14T23:00:00.000Z', processedAt: '2026-01-14T23:00:05.000Z', failedAt: '2026-01-14T23:05:30.000Z', error: 'Database connection timeout', data: { report_type: 'financial' }, attempts: 3, maxAttempts: 3, duration: 330000 },
  { id: 'job_7g8h9i', name: 'Send Push Notification', status: JobStatus.COMPLETED, queue: 'Push Notifications', createdAt: '2026-01-15T08:30:00.000Z', processedAt: '2026-01-15T08:30:01.000Z', completedAt: '2026-01-15T08:30:05.000Z', data: { user_ids: ['user_123', 'user_456'] }, attempts: 1, maxAttempts: 3, duration: 4000 },
  { id: 'job_8h9i0j', name: 'Daily Database Backup', status: JobStatus.ACTIVE, queue: 'Database Backup', createdAt: '2026-01-15T02:00:00.000Z', processedAt: '2026-01-15T02:00:05.000Z', data: { database: 'production', size: '4.2GB' }, attempts: 1, maxAttempts: 3 },
]

const mockJobGroups: JobGroup[] = [
  { id: 'group_email_campaigns', name: 'Email Campaigns', jobCount: 124, activeJobs: 3, waitingJobs: 21, completedJobs: 98, failedJobs: 2, createdAt: '2026-01-01T08:30:45.000Z', updatedAt: '2026-01-15T14:22:33.000Z' },
  { id: 'group_data_imports', name: 'Data Imports', jobCount: 56, activeJobs: 1, waitingJobs: 12, completedJobs: 42, failedJobs: 1, createdAt: '2026-01-05T11:15:22.000Z', updatedAt: '2026-01-15T09:45:12.000Z' },
  { id: 'group_media_processing', name: 'Media Processing', jobCount: 87, activeJobs: 5, waitingJobs: 18, completedJobs: 62, failedJobs: 2, createdAt: '2026-01-08T15:40:10.000Z', updatedAt: '2026-01-15T16:30:45.000Z' },
]

const mockBatches: Batch[] = [
  { id: 'batch_1', name: 'Email Campaign', totalJobs: 500, pendingJobs: 45, processedJobs: 448, failedJobs: 7, progress: 91, status: 'processing', createdAt: '2026-01-15T08:00:00.000Z' },
  { id: 'batch_2', name: 'Image Migration v2', totalJobs: 1200, pendingJobs: 0, processedJobs: 1195, failedJobs: 5, progress: 100, status: 'completed', createdAt: '2026-01-14T22:00:00.000Z', finishedAt: '2026-01-15T04:30:00.000Z' },
  { id: 'batch_3', name: 'Report Generation', totalJobs: 12, pendingJobs: 0, processedJobs: 10, failedJobs: 2, progress: 100, status: 'completed_with_failures', createdAt: '2026-01-14T10:00:00.000Z', finishedAt: '2026-01-14T10:45:00.000Z' },
]

const mockDependencyGraph: JobDependencyGraph = {
  nodes: [
    { id: 'job_1', name: 'Data Extract', status: JobStatus.COMPLETED },
    { id: 'job_2', name: 'Data Transform', status: JobStatus.COMPLETED },
    { id: 'job_3', name: 'Data Load', status: JobStatus.ACTIVE },
    { id: 'job_4', name: 'Generate Report', status: JobStatus.WAITING },
    { id: 'job_5', name: 'Send Email', status: JobStatus.WAITING },
    { id: 'job_6', name: 'Archive Data', status: JobStatus.WAITING },
  ],
  links: [
    { source: 'job_1', target: 'job_2' },
    { source: 'job_2', target: 'job_3' },
    { source: 'job_3', target: 'job_4' },
    { source: 'job_3', target: 'job_5' },
    { source: 'job_3', target: 'job_6' },
  ],
}

function generateMockMetrics(timeRange: string): MetricsData {
  if (!VALID_TIME_RANGES.has(timeRange)) {
    throw new InvalidRequestError(`Invalid timeRange "${timeRange}". Expected 24h, 7d, or 30d`, 400)
  }

  const dataPoints = timeRange === '24h' ? 24 : timeRange === '7d' ? 7 : 30
  const timestamps: string[] = []
  const throughput: number[] = []
  const latency: number[] = []
  const errorRate: number[] = []

  const now = new Date()
  for (let i = dataPoints - 1; i >= 0; i--) {
    const date = new Date(now.getTime())
    if (timeRange === '24h') {
      date.setHours(now.getHours() - i)
      timestamps.push(date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))
    }
    else {
      date.setDate(now.getDate() - i)
      timestamps.push(date.toLocaleDateString([], { month: 'short', day: 'numeric' }))
    }
    throughput.push(Math.round(100 + (Math.random() * 100 - 50)))
    latency.push(Math.round(200 + Math.random() * 300))
    errorRate.push(Math.round(Math.random() * 500) / 100)
  }

  return { throughput, latency, errorRate, timestamps }
}

// ---------------------------------------------------------------------------
// Public Fetch Functions (real data with mock fallback when no queues given)
// ---------------------------------------------------------------------------

export async function fetchQueues(config: DashboardConfig): Promise<Queue[]> {
  if (hasRealQueues(config)) return fetchQueuesReal(config)
  return mockQueues
}

export async function fetchQueueMetrics(config: DashboardConfig): Promise<QueueMetrics[]> {
  if (hasRealQueues(config)) return fetchQueueMetricsReal(config)
  return mockQueues.map(q => ({
    name: q.name,
    waiting: q.pendingJobs,
    active: q.activeJobs,
    completed: q.completedJobs,
    failed: q.failedJobs,
    delayed: 0,
    paused: q.status === 'paused',
    throughput: Math.round(Math.random() * 50 + 10),
    errorRate: q.failedJobs / Math.max(q.jobCount, 1) * 100,
    avgProcessingTime: Math.round(Math.random() * 2000 + 500),
  }))
}

export async function fetchQueueById(config: DashboardConfig, id: string): Promise<Queue | undefined> {
  if (hasRealQueues(config)) return fetchQueueByIdReal(config, id)
  return mockQueues.find(q => q.id === id || q.name === id)
}

export async function fetchJobsWithTotal(
  config: DashboardConfig,
  queue?: string,
  status?: string,
  options: JobQueryOptions = {},
): Promise<{ jobs: JobData[], total: number }> {
  if (status && !VALID_JOB_STATUSES.has(status)) {
    throw new InvalidRequestError(`Invalid job status filter: "${status}"`, 400)
  }
  if (hasRealQueues(config)) return fetchJobsRealWithTotal(config, queue, status, options)

  let filtered = mockJobs
  if (queue) {
    const matchedQueue = mockQueues.find(q => q.id === queue || q.name === queue)
    const targetName = matchedQueue ? matchedQueue.name : queue
    filtered = filtered.filter(j => j.queue === targetName)
  }
  if (status && status !== 'all') {
    filtered = filtered.filter(j => j.status === status)
  }
  if (options.q) {
    filtered = filtered.filter(j => matchesSearchQuery(j, options.q!))
  }
  const total = filtered.length
  const limit = Math.min(options.limit ?? MAX_PAGE_LIMIT, MAX_PAGE_LIMIT)
  const offset = Math.max(0, options.offset ?? 0)
  const sliced = filtered.slice(offset, offset + limit)
  const jobs = options.includeData === false
    ? sliced.map(j => ({ ...j, data: {}, result: undefined }))
    : sliced
  return { jobs, total }
}

export async function fetchJobs(
  config: DashboardConfig,
  queue?: string,
  status?: string,
  options: JobQueryOptions = {},
): Promise<JobData[]> {
  const { jobs } = await fetchJobsWithTotal(config, queue, status, options)
  return jobs
}

export async function fetchJobById(config: DashboardConfig, id: string, queueName?: string): Promise<JobData | undefined> {
  if (hasRealQueues(config)) return fetchJobByIdReal(config, id, queueName)
  return mockJobs.find(j => j.id === id && (!queueName || j.queue === queueName))
}

export async function fetchJobGroups(config: DashboardConfig): Promise<JobGroup[]> {
  if (hasRealQueues(config)) return fetchJobGroupsReal(config)
  return mockJobGroups
}

export async function fetchJobGroupById(config: DashboardConfig, id: string): Promise<JobGroup | undefined> {
  if (hasRealQueues(config)) return fetchJobGroupByIdReal(config, id)
  return mockJobGroups.find(g => g.id === id)
}

export async function fetchJobGroupJobs(config: DashboardConfig, id: string, options: JobQueryOptions = {}): Promise<JobData[]> {
  if (hasRealQueues(config)) return fetchGroupJobsReal(config, id, options)
  const limit = Math.min(options.limit ?? MAX_PAGE_LIMIT, MAX_PAGE_LIMIT)
  const offset = Math.max(0, options.offset ?? 0)
  return mockJobs.slice(offset, offset + Math.min(limit, 3))
}

export async function fetchBatches(config: DashboardConfig): Promise<Batch[]> {
  if (hasRealQueues(config)) return fetchBatchesReal(config)
  return mockBatches
}

export async function fetchBatchById(config: DashboardConfig, id: string): Promise<Batch | undefined> {
  if (hasRealQueues(config)) return fetchBatchByIdReal(config, id)
  return mockBatches.find(b => b.id === id)
}

export async function fetchBatchJobs(config: DashboardConfig, id: string, options: JobQueryOptions = {}): Promise<JobData[]> {
  if (hasRealQueues(config)) return fetchBatchJobsReal(config, id, options)
  const limit = Math.min(options.limit ?? MAX_PAGE_LIMIT, MAX_PAGE_LIMIT)
  const offset = Math.max(0, options.offset ?? 0)
  return mockJobs.slice(offset, offset + Math.min(limit, 4))
}

export async function fetchDependencyGraph(config: DashboardConfig): Promise<JobDependencyGraph> {
  if (!hasRealQueues(config)) {
    return mockDependencyGraph
  }

  const queues = getQueuesFromConfig(config)
  const nodesMap = new Map<string, { id: string, name: string, status: string }>()
  const links: Array<{ source: string, target: string }> = []
  const seenLinks = new Set<string>()

  const addJobNode = (job: any, queueName: string, knownStatus?: string): void => {
    if (nodesMap.size >= 100 && !nodesMap.has(String(job.id))) return
    const mapped = mapJobToJobData(job, queueName, knownStatus, false)
    nodesMap.set(mapped.id, { id: mapped.id, name: mapped.name, status: mapped.status })

    const deps: string[] = Array.isArray(job.dependencies) ? job.dependencies : []
    for (const depId of deps) {
      const linkKey = `${depId}->${mapped.id}`
      if (!seenLinks.has(linkKey)) {
        seenLinks.add(linkKey)
        links.push({ source: String(depId), target: mapped.id })
      }
    }
  }

  outer: for (const q of queues) {
    // Also inspect jobs waiting on unresolved dependencies so edges render before resolution
    try {
      const depWaitIds = (await q.redisClient.send('SMEMBERS', [`${q.keyPrefix}:dependency-wait`])) as string[]
      if (depWaitIds && depWaitIds.length > 0) {
        const depWaitJobs = await hydrateJobsChunked(q, depWaitIds.slice(0, Math.max(0, 100 - nodesMap.size)))
        for (const job of depWaitJobs) {
          addJobNode(job, String(q.name), JobStatus.WAITING)
          if (nodesMap.size >= 100) break outer
        }
      }
    }
    catch {
      // ignore dependency-wait scan error
    }

    for (const status of ['waiting', 'active', 'completed', 'failed', 'delayed', 'paused']) {
      if (nodesMap.size >= 100) break outer
      try {
        const jobs = await q.getJobs(status as any, 0, 49)
        for (const job of jobs) {
          addJobNode(job, String(q.name), status)
          if (nodesMap.size >= 100) break outer
        }
      }
      catch {
        // ignore status error
      }
    }
  }

  // Only include links whose endpoints are present in nodes
  const validLinks = links.filter(l => nodesMap.has(l.source) && nodesMap.has(l.target))
  return {
    nodes: Array.from(nodesMap.values()),
    links: validLinks,
  }
}

export async function fetchMetrics(config: DashboardConfig, timeRange: string = '24h', queue?: string): Promise<MetricsData> {
  if (hasRealQueues(config)) return fetchMetricsReal(config, timeRange, queue)
  return generateMockMetrics(timeRange)
}

export async function fetchDashboardStats(config: DashboardConfig): Promise<DashboardStats> {
  if (hasRealQueues(config)) return fetchDashboardStatsReal(config)
  const totalJobs = mockQueues.reduce((sum, q) => sum + q.jobCount, 0)
  return {
    totalQueues: mockQueues.filter(q => q.status === 'active').length,
    totalJobs,
    activeJobs: mockQueues.reduce((sum, q) => sum + q.activeJobs, 0),
    completedJobs: mockQueues.reduce((sum, q) => sum + q.completedJobs, 0),
    failedJobs: mockQueues.reduce((sum, q) => sum + q.failedJobs, 0),
    throughputPerMinute: 64,
    avgLatency: 245,
    uptime: 86400,
  }
}

// ---------------------------------------------------------------------------
// API Route Handlers
// ---------------------------------------------------------------------------

export function errorResponse(err: unknown): Response {
  if (err instanceof InvalidRequestError) {
    return Response.json({ error: err.message }, { status: err.statusCode })
  }
  return Response.json({ error: 'Internal server error' }, { status: 500 })
}

const SAFE_FORWARDED_HOST_RE = /^[a-zA-Z0-9._:-]{1,255}$/

export function resolveWsUrl(
  req: Request | undefined,
  config: DashboardConfig & typeof defaultConfig,
  opts: { trustedProxy?: boolean } = {},
): string | null {
  if (config.broadcastPort === false) return null

  const trustProxy = opts.trustedProxy ?? (config.trustProxy === true)
  const forwardedProto = trustProxy && req
    ? (req.headers.get('x-forwarded-proto') || '').split(',')[0].trim().toLowerCase()
    : ''
  const forwardedHost = trustProxy && req
    ? (req.headers.get('x-forwarded-host') || '').split(',')[0].trim()
    : ''
  const effectiveProto = forwardedProto === 'https' || forwardedProto === 'http'
    ? `${forwardedProto}:`
    : (req ? new URL(req.url).protocol : 'http:')
  const scheme = effectiveProto === 'https:' ? 'wss' : 'ws'

  if (typeof config.broadcastPort === 'number') {
    const wsHost = config.host === '0.0.0.0' ? 'localhost' : config.host
    return `${scheme}://${wsHost}:${config.broadcastPort}/ws`
  }

  if (req) {
    try {
      const reqUrl = new URL(req.url)
      const host = forwardedHost && SAFE_FORWARDED_HOST_RE.test(forwardedHost)
        ? forwardedHost
        : reqUrl.host
      return `${scheme}://${host}/ws`
    }
    catch {
      // fall through
    }
  }

  const wsHost = config.host === '0.0.0.0' ? 'localhost' : config.host
  return `ws://${wsHost}:${config.port}/ws`
}

export interface ApiRoutesOptions {
  mintWsToken?: (req: Request) => string | null
  isTrustedProxy?: (req: Request) => boolean
}

export function createApiRoutes(
  config: DashboardConfig,
  opts: ApiRoutesOptions = {},
): Record<string, ApiRouteHandler> {
  const resolvedConfig = resolveConfig(config)

  // Singleflight coalescing for hot concurrent overview endpoints (deduplicates simultaneous tab refreshes)
  const inFlight = new Map<string, Promise<unknown>>()
  const coalesce = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const existing = inFlight.get(key) as Promise<T> | undefined
    if (existing) return existing
    const run = fn().finally(() => {
      if (inFlight.get(key) === run) {
        inFlight.delete(key)
      }
    })
    inFlight.set(key, run)
    return run
  }

  return {
    '/api/config': (req: Request): Response => {
      const trustedProxy = opts.isTrustedProxy ? opts.isTrustedProxy(req) : resolvedConfig.trustProxy === true
      const wsUrl = resolveWsUrl(req, resolvedConfig, { trustedProxy })
      const wsToken = wsUrl && opts.mintWsToken ? opts.mintWsToken(req) : null
      return Response.json({
        wsUrl,
        wsToken,
        refreshInterval: resolvedConfig.refreshInterval,
      })
    },
    '/api/stats': async (): Promise<Response> => {
      try {
        return Response.json(await coalesce('stats', () => fetchDashboardStats(resolvedConfig)))
      }
      catch (err) {
        return errorResponse(err)
      }
    },
    '/api/queues': async (): Promise<Response> => {
      try {
        return Response.json(await coalesce('queues', () => fetchQueues(resolvedConfig)))
      }
      catch (err) {
        return errorResponse(err)
      }
    },
    '/api/queues/metrics': async (): Promise<Response> => {
      try {
        return Response.json(await coalesce('queues:metrics', () => fetchQueueMetrics(resolvedConfig)))
      }
      catch (err) {
        return errorResponse(err)
      }
    },
    '/api/jobs': async (req: Request): Promise<Response> => {
      try {
        const url = new URL(req.url)
        const queue = url.searchParams.get('queue') ?? undefined
        const status = url.searchParams.get('status') ?? undefined
        const q = url.searchParams.get('q') ?? undefined
        const includeData = url.searchParams.get('includeData') !== 'false'
        const { limit, offset } = parsePaginationParams(url)
        const { jobs, total } = await fetchJobsWithTotal(resolvedConfig, queue, status, { limit, offset, q, includeData })
        return Response.json(jobs, {
          headers: { 'X-Total-Count': String(total) },
        })
      }
      catch (err) {
        return errorResponse(err)
      }
    },
    '/api/groups': async (): Promise<Response> => {
      try {
        return Response.json(await fetchJobGroups(resolvedConfig))
      }
      catch (err) {
        return errorResponse(err)
      }
    },
    '/api/batches': async (): Promise<Response> => {
      try {
        return Response.json(await fetchBatches(resolvedConfig))
      }
      catch (err) {
        return errorResponse(err)
      }
    },
    '/api/dependencies': async (): Promise<Response> => {
      try {
        return Response.json(await fetchDependencyGraph(resolvedConfig))
      }
      catch (err) {
        return errorResponse(err)
      }
    },
    '/api/metrics': async (req: Request): Promise<Response> => {
      try {
        const url = new URL(req.url)
        const timeRange = url.searchParams.get('timeRange') ?? '24h'
        const queue = url.searchParams.get('queue') ?? undefined
        return Response.json(await fetchMetrics(resolvedConfig, timeRange, queue))
      }
      catch (err) {
        return errorResponse(err)
      }
    },
    '/api/metrics/prometheus': async (): Promise<Response> => {
      try {
        const text = await fetchPrometheusMetrics(resolvedConfig)
        return new Response(text, {
          headers: { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' },
        })
      }
      catch (err) {
        return errorResponse(err)
      }
    },
    '/api/dlq': async (req: Request): Promise<Response> => {
      try {
        const url = new URL(req.url)
        const queue = url.searchParams.get('queue') ?? undefined
        const { limit, offset } = parsePaginationParams(url)
        const { jobs, total } = await fetchDlqJobsWithTotal(resolvedConfig, queue, limit, offset)
        return Response.json(jobs, {
          headers: { 'X-Total-Count': String(total) },
        })
      }
      catch (err) {
        return errorResponse(err)
      }
    },
    '/api/schedules': async (): Promise<Response> => {
      try {
        return Response.json(await fetchCronSchedules(resolvedConfig))
      }
      catch (err) {
        return errorResponse(err)
      }
    },
    '/api/workers': async (): Promise<Response> => {
      try {
        return Response.json(await fetchWorkersInfo(resolvedConfig))
      }
      catch (err) {
        return errorResponse(err)
      }
    },
  }
}
