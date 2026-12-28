import type { BatchRecord, HistoryOptions, HistoryPoint } from '@stacksjs/bun-queue'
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
  MetricsSummary,
  Queue,
  QueueMetrics,
  WorkerClusterInfo,
} from './types'
import { DEFAULT_ATTEMPTS, findBusBatch, listBusBatches, normalizeHash } from '@stacksjs/bun-queue'
import { getClientUrl } from './request-origin'
import { JobStatus } from './types'

export type ApiRouteHandler = (req: Request) => Response | Promise<Response>

export interface JobQueryOptions {
  limit?: number
  offset?: number
  q?: string
  includeData?: boolean
}

const defaultConfig: Required<Pick<DashboardConfig, 'port' | 'host'>> = {
  port: 4400,
  host: '127.0.0.1',
}

const VALID_JOB_STATUSES = new Set<string>(['all', 'waiting', 'active', 'completed', 'failed', 'delayed', 'paused', 'blocked'])
const MAX_GRAPH_JOBS = 100
const GRAPH_JOBS_PER_STATUS = 50
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const TIME_RANGES: Record<string, HistoryOptions> = {
  '1h': { range: HOUR, interval: MINUTE },
  '24h': { range: DAY, interval: HOUR },
  '7d': { range: 7 * DAY, interval: 6 * HOUR },
  '30d': { range: 30 * DAY, interval: DAY },
}
/** What current rates are averaged over. */
const RECENT: HistoryOptions = { range: 5 * MINUTE, interval: MINUTE }
const MAX_PAGE_LIMIT = 100
const HYDRATION_CHUNK_SIZE = 25
/** The order in which a listing over all states shows them: what is happening now comes first. */
const LISTED_STATUSES = ['active', 'waiting', 'paused', 'delayed', 'blocked', 'failed', 'completed'] as const
/** Jobs one search request reads at most. */
const MAX_SEARCHED_JOBS = 5000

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

const queueIds = new WeakMap<object, string>()

/**
 * What the dashboard calls a queue: its name. Queues of the same name on several connections
 * would be mistaken for each other, so all but the first get their prefix in front.
 */
export function getQueueId(queue: any): string {
  return queueIds.get(queue) ?? String(queue.name)
}

export function getQueuesFromConfig(config: DashboardConfig): any[] {
  const queues = collectQueues(config)
  const taken = new Set<string>()
  for (const queue of queues) {
    const qualified = `${queue.prefix}:${queue.name}`
    let id = [String(queue.name), qualified].find(candidate => !taken.has(candidate))
    for (let n = 2; !id; n++) {
      if (!taken.has(`${qualified}#${n}`)) id = `${qualified}#${n}`
    }
    taken.add(id)
    queueIds.set(queue, id)
  }
  return queues
}

function collectQueues(config: DashboardConfig): any[] {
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

function findQueue(config: DashboardConfig, queueName: string): any | undefined {
  return getQueuesFromConfig(config).find((q: any) => getQueueId(q) === queueName)
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** The queue of that name, or all queues without one. Returns null if there is no such queue. */
function selectQueues(config: DashboardConfig, queueName?: string): any[] | null {
  if (!queueName) return getQueuesFromConfig(config)
  const queue = findQueue(config, queueName)
  return queue ? [queue] : null
}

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
    + (counts.blocked || 0)
}

/** Jobs that have not started, whatever they wait for. */
function countPending(counts: Record<string, number>): number {
  return (counts.waiting || 0) + (counts.delayed || 0) + (counts.paused || 0) + (counts.blocked || 0)
}

export function parsePaginationParams(url: URL): { limit: number, offset: number } {
  const rawLimit = url.searchParams.get('limit')
  const rawOffset = url.searchParams.get('offset')

  let limit = MAX_PAGE_LIMIT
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


async function hydrateJobsChunked(q: any, ids: string[]): Promise<any[]> {
  const results: any[] = []
  for (let i = 0; i < ids.length; i += HYDRATION_CHUNK_SIZE) {
    const chunk = ids.slice(i, i + HYDRATION_CHUNK_SIZE)
    const hydrated = await Promise.all(chunk.map((id: string) => q.getJob(id)))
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
    data: includeData ? job.data : undefined,
    result: includeData ? job.returnvalue : undefined,
    error: job.failedReason,
    attempts: Number(job.attemptsMade || 0),
    maxAttempts: Number(job.opts?.attempts ?? DEFAULT_ATTEMPTS),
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

interface PageSource<R> {
  count: number
  /** Load the items at positions `start` to `end`, both included. */
  load: (start: number, end: number) => Promise<R[]>
}

/** Load one page of several lists as if they were joined, reading only that page's items. */
async function loadPage<R>(sources: Array<PageSource<R>>, offset: number, limit: number): Promise<R[]> {
  const parts: Array<Promise<R[]>> = []
  let skip = offset
  let wanted = limit
  for (const { count, load } of sources) {
    if (wanted === 0) break
    const take = Math.min(wanted, Math.max(0, count - skip))
    if (take > 0) parts.push(load(skip, skip + take - 1))
    skip = Math.max(0, skip - count)
    wanted -= take
  }
  return (await Promise.all(parts)).flat()
}

function matchesSearchQuery(job: JobData, query: string): boolean {
  const needle = query.toLowerCase()
  return job.id.toLowerCase().includes(needle)
    || job.name.toLowerCase().includes(needle)
    || job.queue.toLowerCase().includes(needle)
    || (typeof job.error === 'string' ? job.error.toLowerCase().includes(needle) : false)
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

export async function fetchQueues(config: DashboardConfig): Promise<Queue[]> {
  const queues = getQueuesFromConfig(config)
  return Promise.all(queues.map(async (q: any): Promise<Queue> => {
    const counts = (await q.getJobCounts()) as Record<string, number>
    const total = sumJobCounts(counts)
    const isPaused = Boolean(await q.isPaused())

    return {
      id: getQueueId(q),
      name: getQueueId(q),
      status: deriveQueueStatus(counts, isPaused),
      jobCount: total,
      pendingJobs: countPending(counts),
      activeJobs: counts.active || 0,
      completedJobs: counts.completed || 0,
      failedJobs: counts.failed || 0,
    }
  }))
}

/** Percentage of the finished jobs that failed, or null if none finished. */
function getErrorRate({ completed, failed }: Pick<HistoryPoint, 'completed' | 'failed'>): number | null {
  return completed + failed > 0 ? Math.round(failed / (completed + failed) * 10_000) / 100 : null
}

function averageDuration(points: HistoryPoint[]): number | null {
  const timed = points.filter(point => point.avgDuration !== null)
  const jobs = timed.reduce((sum, point) => sum + point.completed + point.failed, 0)
  return jobs > 0
    ? Math.round(timed.reduce((sum, point) => sum + point.avgDuration! * (point.completed + point.failed), 0) / jobs)
    : null
}

function sumPoints(points: HistoryPoint[], time: number): HistoryPoint {
  return {
    time,
    completed: points.reduce((sum, point) => sum + point.completed, 0),
    failed: points.reduce((sum, point) => sum + point.failed, 0),
    avgDuration: averageDuration(points),
  }
}

/** Add up the same intervals of several queues. */
function mergeHistories(histories: HistoryPoint[][], { range, interval }: HistoryOptions): HistoryPoint[] {
  const end = Math.max(Date.now(), ...histories.map(points => points.at(-1)!.time + interval))
  return Array.from({ length: range / interval }, (_, i) =>
    sumPoints(histories.map(points => points[i]), histories[0]?.[i].time ?? end - range + i * interval))
}

function summarizeHistory(points: HistoryPoint[], range: number): MetricsSummary {
  const total = sumPoints(points, 0)
  return {
    throughputPerMinute: Math.round((total.completed + total.failed) / (range / MINUTE) * 100) / 100,
    avgLatency: total.avgDuration,
    errorRate: getErrorRate(total),
  }
}

export async function fetchQueueMetrics(config: DashboardConfig): Promise<QueueMetrics[]> {
  const queues = getQueuesFromConfig(config)
  return Promise.all(queues.map(async (q: any): Promise<QueueMetrics> => {
    const [counts, history] = await Promise.all([
      q.getJobCounts() as Promise<Record<string, number>>,
      q.getMetricsHistory(RECENT),
    ])
    const isPaused = Boolean(await q.isPaused())
    const recent = summarizeHistory(history, RECENT.range)

    return {
      name: getQueueId(q),
      waiting: counts.waiting || 0,
      active: counts.active || 0,
      completed: counts.completed || 0,
      failed: counts.failed || 0,
      delayed: counts.delayed || 0,
      paused: isPaused,
      throughput: recent.throughputPerMinute,
      errorRate: recent.errorRate ?? 0,
      avgProcessingTime: recent.avgLatency ?? 0,
    }
  }))
}

export async function fetchQueueById(config: DashboardConfig, id: string): Promise<Queue | undefined> {
  const q = findQueue(config, id)
  if (!q) return undefined

  const counts = (await q.getJobCounts()) as Record<string, number>
  const total = sumJobCounts(counts)
  const isPaused = Boolean(await q.isPaused())

  return {
    id: getQueueId(q),
    name: getQueueId(q),
    status: deriveQueueStatus(counts, isPaused),
    jobCount: total,
    pendingJobs: countPending(counts),
    activeJobs: counts.active || 0,
    completedJobs: counts.completed || 0,
    failedJobs: counts.failed || 0,
  }
}

export async function fetchJobsWithTotal(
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
    ? queues.filter((q: any) => getQueueId(q) === queueFilter)
    : queues

  if (filtered.length === 0) {
    return { jobs: [], total: 0 }
  }

  const statuses: readonly string[] = (statusFilter && statusFilter !== 'all')
    ? [statusFilter]
    : LISTED_STATUSES

  const limit = Math.min(options.limit ?? MAX_PAGE_LIMIT, MAX_PAGE_LIMIT)
  const offset = Math.max(0, options.offset ?? 0)
  const includeData = options.includeData !== false

  const withCounts = await Promise.all(filtered.map(async (q: any) => ({ q, counts: await q.getJobCounts() })))
  // Whole lists one after the other, each in the queue's own order, so that pages never overlap
  const sources = statuses.flatMap(status => withCounts.map(({ q, counts }): PageSource<JobData> => ({
    count: Number(counts[status]) || 0,
    load: async (start, end) => {
      const jobs = await q.getJobs(status, start, end)
      return jobs.map((job: any) => mapJobToJobData(job, getQueueId(q), status, includeData))
    },
  })))

  const search = options.q?.trim()
  if (!search) {
    return { jobs: await loadPage(sources, offset, limit), total: sources.reduce((sum, source) => sum + source.count, 0) }
  }

  const matches: JobData[] = []
  let budget = MAX_SEARCHED_JOBS
  for (const { count, load } of sources) {
    for (let start = 0; start < count && budget > 0; start += MAX_PAGE_LIMIT) {
      const size = Math.min(MAX_PAGE_LIMIT, count - start, budget)
      budget -= size
      matches.push(...(await load(start, start + size - 1)).filter(job => matchesSearchQuery(job, search)))
    }
  }
  return { jobs: matches.slice(offset, offset + limit), total: matches.length }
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

/**
 * Find a job by id. A queue that cannot be read only matters if no other queue has the job:
 * then the job may exist, which must not look like "not found".
 */
async function findJob(config: DashboardConfig, id: string, queueName?: string): Promise<{ q: any, job: any } | undefined> {
  const queues = getQueuesFromConfig(config).filter((q: any) => !queueName || getQueueId(q) === queueName)
  const results = await Promise.allSettled(queues.map(async (q: any) => ({ q, job: await q.getJob(id) })))
  for (const result of results) {
    if (result.status === 'fulfilled' && result.value.job) return result.value
  }
  const failure = results.find(result => result.status === 'rejected')
  if (failure) throw failure.reason
  return undefined
}

async function getJobStatus(job: any): Promise<string> {
  const state = await job.getState()
  // "unknown" is a job that changed its state between two reads
  return state === 'unknown' ? JobStatus.WAITING : state
}

async function describeJob({ q, job }: { q: any, job: any }): Promise<JobData> {
  return mapJobToJobData(job, getQueueId(q), await getJobStatus(job), true)
}

export async function fetchJobById(config: DashboardConfig, id: string, queueName?: string): Promise<JobData | undefined> {
  const found = await findJob(config, id, queueName)
  return found && describeJob(found)
}

/** The queues of each group. A group that several connections know has the queues of all of them. */
async function findGroups(config: DashboardConfig): Promise<Map<string, any[]>> {
  const stores: Array<{ client: any, prefix: string, queues: any[] }> = []
  for (const q of getQueuesFromConfig(config)) {
    const store = stores.find(({ client, prefix }) => client === q.redisClient && prefix === q.prefix)
    if (store) store.queues.push(q)
    else stores.push({ client: q.redisClient, prefix: q.prefix, queues: [q] })
  }

  const groups = new Map<string, any[]>()
  await Promise.all(stores.map(async ({ client, prefix, queues }) => {
    const names: string[] = await client.send('SMEMBERS', [`${prefix}:groups`]) ?? []
    await Promise.all(names.map(async (name) => {
      const members: string[] = await client.send('SMEMBERS', [`${prefix}:group:${name}`]) ?? []
      groups.set(name, [...groups.get(name) ?? [], ...queues.filter(q => members.includes(String(q.name)))])
    }))
  }))
  return groups
}

async function summarizeGroup(name: string, queues: any[]): Promise<JobGroup> {
  const counts: Array<Record<string, number>> = await Promise.all(queues.map(q => q.getJobCounts()))
  const sum = (...statuses: string[]): number =>
    counts.reduce((total, count) => total + statuses.reduce((n, status) => n + (count[status] || 0), 0), 0)
  return {
    id: name,
    name,
    jobCount: counts.reduce((total, count) => total + sumJobCounts(count), 0),
    activeJobs: sum('active'),
    waitingJobs: sum('waiting', 'delayed', 'paused', 'blocked'),
    completedJobs: sum('completed'),
    failedJobs: sum('failed'),
  }
}

export async function fetchJobGroups(config: DashboardConfig): Promise<JobGroup[]> {
  const groups = [...await findGroups(config)].sort(([a], [b]) => a.localeCompare(b))
  return Promise.all(groups.map(([name, queues]) => summarizeGroup(name, queues)))
}

export async function fetchJobGroupById(config: DashboardConfig, groupId: string): Promise<JobGroup | undefined> {
  validateIdentifier(groupId, 'group ID')
  const queues = (await findGroups(config)).get(groupId)
  return queues && summarizeGroup(groupId, queues)
}

export async function fetchJobGroupJobs(config: DashboardConfig, groupId: string, options: JobQueryOptions = {}): Promise<JobData[]> {
  validateIdentifier(groupId, 'group ID')
  const queues = (await findGroups(config)).get(groupId) ?? []
  const limit = Math.min(options.limit ?? MAX_PAGE_LIMIT, MAX_PAGE_LIMIT)
  const offset = Math.max(0, options.offset ?? 0)
  const includeData = options.includeData !== false

  const withCounts = await Promise.all(queues.map(async (q: any) => ({ q, counts: await q.getJobCounts() })))
  return loadPage(LISTED_STATUSES.flatMap(status => withCounts.map(({ q, counts }) => ({
    count: Number(counts[status]) || 0,
    load: async (start: number, end: number) => {
      const jobs = await q.getJobs(status, start, end)
      return jobs.map((job: any) => mapJobToJobData(job, getQueueId(q), status, includeData)) as JobData[]
    },
  }))), offset, limit)
}

/** A batch of a `BatchProcessor`. */
async function readProcessorBatch(q: any, batchId: string): Promise<Batch | undefined> {
  const [raw, listLen] = await Promise.all([
    q.redisClient.send('HGETALL', [`${q.keyPrefix}:batch:${batchId}`]),
    q.redisClient.send('LLEN', [`${q.keyPrefix}:batch:${batchId}:jobs`]),
  ])
  const data = normalizeHash(raw)
  if (!data) return undefined

  const totalJobs = Number(listLen) || 0
  const progress = Number(data.progress) || 0
  const status = data.status || 'waiting'
  const succeeded = status === 'completed' ? totalJobs : Math.round((progress / 100) * totalJobs)
  // What is left when a batch fails, fails with it
  const failedJobs = status === 'failed' ? totalJobs - succeeded : 0

  return {
    id: batchId,
    name: data.name || batchId,
    totalJobs,
    pendingJobs: totalJobs - succeeded - failedJobs,
    processedJobs: succeeded + failedJobs,
    failedJobs,
    progress,
    status,
    createdAt: formatTimestamp(Number(data.timestamp)),
    startedAt: data.processingAt ? formatTimestamp(Number(data.processingAt)) : undefined,
    finishedAt: data.finishedAt ? formatTimestamp(Number(data.finishedAt)) : undefined,
  }
}

/** A batch of `Bus.batch()`. */
function mapBusBatch(batch: BatchRecord): Batch {
  return {
    id: batch.id,
    name: batch.name || batch.id,
    totalJobs: batch.totalJobs,
    pendingJobs: batch.pendingJobs,
    processedJobs: batch.processedJobs,
    failedJobs: batch.failedJobs,
    progress: batch.progress(),
    status: batch.status,
    createdAt: formatTimestamp(batch.createdAt.getTime()),
    finishedAt: formatTimestamp(batch.finishedAt?.getTime()) || undefined,
  }
}

export async function fetchBatches(config: DashboardConfig): Promise<Batch[]> {
  const perQueue = await Promise.all(getQueuesFromConfig(config).map(async (q: any) => {
    const [ids, busBatches] = await Promise.all([
      q.redisClient.send('SMEMBERS', [`${q.keyPrefix}:batches`]) as Promise<string[] | null>,
      listBusBatches(q),
    ])
    const batches = await Promise.all((ids ?? []).map(id => readProcessorBatch(q, id)))
    return [...batches.filter(batch => batch !== undefined), ...busBatches.map(mapBusBatch)]
  }))

  return perQueue.flat().sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

export async function fetchBatchById(config: DashboardConfig, batchId: string): Promise<Batch | undefined> {
  validateIdentifier(batchId, 'batch ID')
  const results = await Promise.all(getQueuesFromConfig(config).map(async (q: any) => {
    const [batch, busBatch] = await Promise.all([readProcessorBatch(q, batchId), findBusBatch(q, batchId)])
    return batch ?? (busBatch && mapBusBatch(busBatch))
  }))
  return results.find(batch => batch) ?? undefined
}

export async function fetchBatchJobs(config: DashboardConfig, batchId: string, options: JobQueryOptions = {}): Promise<JobData[]> {
  validateIdentifier(batchId, 'batch ID')
  const queues = getQueuesFromConfig(config)
  const limit = Math.min(options.limit ?? MAX_PAGE_LIMIT, MAX_PAGE_LIMIT)
  const offset = Math.max(0, options.offset ?? 0)
  const includeData = options.includeData !== false

  for (const q of queues) {
    const [ids, busIds] = await Promise.all(['batch', 'bus-batch'].map(kind =>
      q.redisClient.send('LRANGE', [`${q.keyPrefix}:${kind}:${batchId}:jobs`, String(offset), String(offset + limit - 1)]) as Promise<string[]>,
    ))
    if (ids.length > 0) {
      const jobs = await hydrateJobsChunked(q, ids)
      return jobs.map((job: any) => mapJobToJobData(job, getQueueId(q), undefined, includeData))
    }
    if (busIds.length > 0) {
      // Its jobs may be in several queues
      const found = await Promise.all(busIds.map(async (entry) => {
        const [, name, id] = JSON.parse(entry) as [string, string, string]
        const queue = queues.find((other: any) => other.name === name && other.prefix === q.prefix)
        const job = await queue?.getJob(id)
        return job && mapJobToJobData(job, getQueueId(queue), await getJobStatus(job), includeData)
      }))
      return found.filter(job => job)
    }
  }
  return []
}

export async function fetchDashboardStats(config: DashboardConfig): Promise<DashboardStats> {
  const queues = getQueuesFromConfig(config)
  const perQueue = await Promise.all(queues.map(async (q: any) => {
    const [counts, history] = await Promise.all([
      q.getJobCounts() as Promise<Record<string, number>>,
      q.getMetricsHistory(RECENT),
    ])
    return { counts, history }
  }))

  let totalJobs = 0
  let activeJobs = 0
  let completedJobs = 0
  let failedJobs = 0
  let totalQueues = 0

  for (const { counts } of perQueue) {
    totalJobs += sumJobCounts(counts)
    activeJobs += counts.active || 0
    completedJobs += counts.completed || 0
    failedJobs += counts.failed || 0
    if ((counts.active || 0) > 0 || (counts.waiting || 0) > 0) totalQueues += 1
  }
  const recent = summarizeHistory(mergeHistories(perQueue.map(({ history }) => history), RECENT), RECENT.range)

  return {
    totalQueues,
    totalJobs,
    activeJobs,
    completedJobs,
    failedJobs,
    throughputPerMinute: recent.throughputPerMinute,
    avgLatency: recent.avgLatency ?? 0,
    errorRate: recent.errorRate ?? 0,
    uptime: Math.floor(process.uptime()),
  }
}

export async function fetchMetrics(config: DashboardConfig, timeRange = '24h', queueFilter?: string): Promise<MetricsData> {
  if (!Object.hasOwn(TIME_RANGES, timeRange)) {
    throw new InvalidRequestError(`Invalid timeRange "${timeRange}". Expected ${Object.keys(TIME_RANGES).join(', ')}`, 400)
  }
  const options = TIME_RANGES[timeRange]
  const queues = getQueuesFromConfig(config).filter((q: any) => !queueFilter || getQueueId(q) === queueFilter)
  const points = mergeHistories(await Promise.all(queues.map(q => q.getMetricsHistory(options))), options)
  return {
    interval: options.interval,
    timestamps: points.map(point => point.time),
    throughput: points.map(point => point.completed + point.failed),
    latency: points.map(point => point.avgDuration),
    errorRate: points.map(getErrorRate),
    summary: summarizeHistory(points, options.range),
  }
}

// ---------------------------------------------------------------------------
// Operational Actions (Queue, Job, Bulk, DLQ, Cron, Workers)
// ---------------------------------------------------------------------------

/** Retry a failed job. Throws a 409 `InvalidRequestError` if it is not failed. */
export async function retryJobById(config: DashboardConfig, id: string, queueName?: string): Promise<boolean> {
  const found = await findJob(config, id, queueName)
  if (!found) return false
  if (!(await found.q.retryJob(id))) {
    throw new InvalidRequestError(`Job ${id} is not failed, so it cannot be retried`, 409)
  }
  return true
}

/** Delete a job. Throws a 409 `InvalidRequestError` while the job is running. */
export async function deleteJobById(config: DashboardConfig, id: string, queueName?: string): Promise<boolean> {
  const found = await findJob(config, id, queueName)
  if (!found) return false
  if (!(await found.q.removeJob(id, { unlessActive: true }))) {
    throw new InvalidRequestError(`Job ${id} is running, so it cannot be deleted`, 409)
  }
  return true
}

export async function fetchJobLogs(
  config: DashboardConfig,
  id: string,
  queueName?: string,
): Promise<{ id: string, queue: string, logs: string[] } | null> {
  const found = await findJob(config, id, queueName)
  if (!found) return null
  const logs = await found.job.getLogs()
  return { id: String(found.job.id), queue: getQueueId(found.q), logs: logs.map(String) }
}

export async function updateJobData(
  config: DashboardConfig,
  id: string,
  data: unknown,
  queueName?: string,
): Promise<JobData | null> {
  const found = await findJob(config, id, queueName)
  if (!found || !(await found.job.updateData(data))) return null
  const job = await found.q.getJob(id)
  return job ? describeJob({ q: found.q, job }) : null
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

/** Retry all failed jobs of one queue or of every queue. Returns null if there is no such queue. */
export async function retryAllFailedJobs(config: DashboardConfig, queueName?: string): Promise<{ retried: number } | null> {
  const queues = selectQueues(config, queueName)
  if (!queues) return null
  const counts = await Promise.all(queues.map(queue => queue.retryAllFailed() as Promise<number>))
  return { retried: counts.reduce((sum, count) => sum + count, 0) }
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
  const q = findQueue(config, id)
  if (!q) return false
  await q.pause()
  return true
}

export async function resumeQueueById(config: DashboardConfig, id: string): Promise<boolean> {
  const q = findQueue(config, id)
  if (!q) return false
  await q.resume()
  return true
}

/** Drop every pending job. Running and finished jobs, dead letters and schedules stay. */
export async function emptyQueueById(config: DashboardConfig, id: string): Promise<boolean> {
  const q = findQueue(config, id)
  if (!q) return false
  await q.drain()
  return true
}

/**
 * Delete a queue with everything it holds, schedules and dead letters included.
 * Throws a 409 `InvalidRequestError` while jobs are running.
 */
export async function obliterateQueueById(config: DashboardConfig, id: string): Promise<boolean> {
  const q = findQueue(config, id)
  if (!q) return false
  const { active } = await q.getJobCounts()
  if (active > 0) {
    throw new InvalidRequestError(`Queue ${id} still has ${active} running jobs`, 409)
  }
  await q.obliterate()
  return true
}

export async function cleanQueueById(
  config: DashboardConfig,
  id: string,
  graceMs = 0,
  status: 'completed' | 'failed' | 'delayed' | 'waiting' = 'completed',
): Promise<{ cleaned: number } | null> {
  const q = findQueue(config, id)
  if (!q) return null
  return { cleaned: (await q.clean(Math.max(0, graceMs), status)).length }
}

export async function addJobToQueue(
  config: DashboardConfig,
  id: string,
  payload: { data?: unknown, opts?: Record<string, any> },
): Promise<JobData | null> {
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

  const job = await q.add(payload.data === undefined ? {} : payload.data, safeOpts)
  return mapJobToJobData(job, getQueueId(q), safeOpts.delay ? JobStatus.DELAYED : JobStatus.WAITING, true)
}

export async function fetchDlqJobsWithTotal(
  config: DashboardConfig,
  queueId?: string,
  limit: number = MAX_PAGE_LIMIT,
  offset: number = 0,
): Promise<{ jobs: DlqJobData[], total: number }> {
  const queues = queueId
    ? getQueuesFromConfig(config).filter((q: any) => getQueueId(q) === queueId)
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
    data: job.data,
    failedReason: job.failedReason,
    attemptsMade: Number(job.attemptsMade || 0),
    movedAt: formatTimestamp(job.finishedOn || job.timestamp),
    originalTimestamp: formatTimestamp(job.timestamp),
  })

  const sources = await Promise.all(queues.map(async (q: any): Promise<PageSource<DlqJobData>> => ({
    count: await q.getDeadLetterQueue().count(),
    load: async (start, end) => (await q.getDeadLetterJobs(start, end)).map((job: any) => mapDlqJob(job, getQueueId(q))),
  })))
  return {
    jobs: await loadPage(sources, boundedOffset, boundedLimit),
    total: sources.reduce((sum, source) => sum + source.count, 0),
  }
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
  const q = findQueue(config, queueId)
  if (!q || typeof q.republishDeadLetterJob !== 'function') return false
  const republished = await q.republishDeadLetterJob(jobId, { resetRetries: true })
  return Boolean(republished)
}

/** Republish all dead letters of one queue or of every queue. Returns null if there is no such queue. */
export async function republishAllDlqJobs(config: DashboardConfig, queueName?: string): Promise<{ republished: number, failed: number } | null> {
  const queues = selectQueues(config, queueName)
  if (!queues) return null
  const results = await Promise.all(queues.map(queue =>
    queue.getDeadLetterQueue().republishAll({ resetRetries: true }) as Promise<{ republished: number, failed: number }>,
  ))
  return results.reduce((sum, { republished, failed }) => ({
    republished: sum.republished + republished,
    failed: sum.failed + failed,
  }), { republished: 0, failed: 0 })
}

export async function removeDlqJob(config: DashboardConfig, queueId: string, jobId: string): Promise<boolean> {
  const q = findQueue(config, queueId)
  if (!q || typeof q.removeDeadLetterJob !== 'function') return false
  return Boolean(await q.removeDeadLetterJob(jobId))
}

export async function clearDlq(config: DashboardConfig, queueId: string): Promise<boolean> {
  const q = findQueue(config, queueId)
  if (!q || typeof q.clearDeadLetterQueue !== 'function') return false
  await q.clearDeadLetterQueue()
  return true
}

export async function fetchCronSchedules(config: DashboardConfig): Promise<CronScheduleData[]> {
  const perQueue = await Promise.all(getQueuesFromConfig(config).map(async (q: any) => {
    const schedules = await q.getCronScheduler().listSchedules()
    return schedules.map((s: any): CronScheduleData => ({
      id: String(s.id),
      queue: getQueueId(q),
      cronExpression: String(s.cronExpression || (s.every ? `every ${s.every}ms` : '')),
      every: s.every,
      timezone: s.timezone,
      paused: Boolean(s.paused),
      nextRun: s.nextRunAt ? formatTimestamp(s.nextRunAt) : undefined,
      runCount: s.count,
      limit: s.limit,
    }))
  }))
  return perQueue.flat()
}

export async function deleteCronSchedule(config: DashboardConfig, queueId: string, scheduleId: string): Promise<boolean> {
  return Boolean(await findQueue(config, queueId)?.unscheduleCron(scheduleId))
}

export async function pauseCronSchedule(config: DashboardConfig, queueId: string, scheduleId: string): Promise<boolean> {
  return Boolean(await findQueue(config, queueId)?.getCronScheduler().pauseSchedule(scheduleId))
}

export async function resumeCronSchedule(config: DashboardConfig, queueId: string, scheduleId: string): Promise<boolean> {
  return Boolean(await findQueue(config, queueId)?.getCronScheduler().resumeSchedule(scheduleId))
}

export async function triggerCronSchedule(
  config: DashboardConfig,
  queueId: string,
  scheduleId: string,
): Promise<{ triggered: boolean, queue: string, id: string, jobId: string } | null> {
  const jobId = await findQueue(config, queueId)?.getCronScheduler().triggerNow(scheduleId)
  return jobId ? { triggered: true, queue: queueId, id: scheduleId, jobId } : null
}

export async function fetchWorkersInfo(config: DashboardConfig): Promise<WorkerClusterInfo[]> {
  const queues = getQueuesFromConfig(config)
  return Promise.all(queues.map(async (q: any): Promise<WorkerClusterInfo> => {
    if (typeof q.getClusterInfo === 'function') {
      const info = await q.getClusterInfo()
      if (info && typeof info === 'object') {
        // Support legacy/mock object shape `{ enabled, instances: [...] }`
        if ('enabled' in info && typeof info.enabled === 'boolean') {
          return {
            queue: getQueueId(q),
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
          ? await q.getLeaderId()
          : null
        return {
          queue: getQueueId(q),
          enabled: true,
          instanceId: typeof q.instanceId === 'string' ? q.instanceId : undefined,
          isLeader,
          leaderId,
          instanceCount: instances.length,
          instances,
        }
      }
    }
    return {
      queue: getQueueId(q),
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
  if (queues.length === 0) {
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
  if (queues.length === 0) {
    return `# HELP ${metricPrefix}_queues_total Total registered queues.\n# TYPE ${metricPrefix}_queues_total gauge\n${metricPrefix}_queues_total 0\n`
  }

  const perQueueBlocks = await Promise.all(queues.map(async (q: any) => {
    const collector = typeof q.getMetricsCollector === 'function' ? q.getMetricsCollector() : null
    if (collector && typeof collector.toPrometheus === 'function') {
      return await collector.toPrometheus(metricPrefix)
    }
    const counts = (await q.getJobCounts()) as Record<string, number>
    const qLabel = `queue="${escapePromLabel(getQueueId(q))}"`
    return [
      `${metricPrefix}_jobs_waiting{${qLabel}} ${counts.waiting || 0}`,
      `${metricPrefix}_jobs_active{${qLabel}} ${counts.active || 0}`,
      `${metricPrefix}_jobs_delayed{${qLabel}} ${counts.delayed || 0}`,
      `${metricPrefix}_jobs_completed_total{${qLabel}} ${counts.completed || 0}`,
      `${metricPrefix}_jobs_failed_total{${qLabel}} ${counts.failed || 0}`,
    ].join('\n')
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

/** The newest jobs that depend on others, with the jobs they depend on. */
export async function fetchDependencyGraph(config: DashboardConfig): Promise<JobDependencyGraph> {
  interface Found { q: any, job: any, status: string }
  const queues = getQueuesFromConfig(config)

  const lists = await Promise.all(queues.flatMap((q: any) => LISTED_STATUSES.map(async status =>
    (await q.getJobs(status, 0, GRAPH_JOBS_PER_STATUS - 1)).map((job: any): Found => ({ q, job, status })))))
  const known = new Map<string, Found>(lists.flat().map((found: Found) => [String(found.job.id), found]))
  const dependenciesOf = ({ job }: Found): string[] => (job.dependencies ?? []).map(String)

  const shown = new Map<string, Found>()
  let next = [...known.values()].filter(found => dependenciesOf(found).length > 0)
  while (next.length > 0 && shown.size < MAX_GRAPH_JOBS) {
    next = next.slice(0, MAX_GRAPH_JOBS - shown.size)
    for (const found of next) shown.set(String(found.job.id), found)
    const missing = new Set(next.flatMap(dependenciesOf).filter(id => !shown.has(id)))
    const loaded = await Promise.all([...missing].slice(0, MAX_GRAPH_JOBS - shown.size).map(async (id) => {
      if (known.has(id)) return known.get(id)
      const found = await findJob(config, id)
      return found && { ...found, status: await getJobStatus(found.job) }
    }))
    next = loaded.filter(found => found !== undefined)
  }

  return {
    nodes: [...shown].map(([id, { q, job, status }]) => ({ id, name: String(job.name || q.name), queue: getQueueId(q), status })),
    links: [...shown].flatMap(([target, found]) =>
      dependenciesOf(found).filter(id => shown.has(id)).map(source => ({ source, target }))),
  }
}

// ---------------------------------------------------------------------------
// API Route Handlers
// ---------------------------------------------------------------------------

export function errorResponse(err: unknown): Response {
  if (err instanceof InvalidRequestError) {
    return Response.json({ error: err.message }, { status: err.statusCode })
  }
  // The browser only learns that something failed, so the reason has to be found here
  // eslint-disable-next-line no-console
  console.error('[bun-queue dashboard]', err)
  return Response.json({ error: 'Internal server error' }, { status: 500 })
}

export function resolveWsUrl(
  req: Request | undefined,
  config: DashboardConfig & typeof defaultConfig,
  opts: { trustedProxy?: boolean } = {},
): string | null {
  if (config.broadcastPort === false) return null

  // Listening on every address is not an address a browser can connect to
  const ownHost = ['0.0.0.0', '::', '[::]'].includes(config.host) ? 'localhost' : config.host
  const ownUrl = `http://${ownHost.includes(':') && !ownHost.startsWith('[') ? `[${ownHost}]` : ownHost}:${config.port}`
  const url = req ? getClientUrl(req, opts.trustedProxy ?? (config.trustProxy === true)) : new URL(ownUrl)
  if (typeof config.broadcastPort === 'number') url.port = String(config.broadcastPort)
  return `${url.protocol === 'https:' ? 'wss' : 'ws'}://${url.host}/ws`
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
        readOnly: Boolean(resolvedConfig.readOnly),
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
