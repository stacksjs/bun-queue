import type { Batch, DashboardConfig, DashboardStats, JobData, JobDependencyGraph, JobGroup, MetricsData, Queue, QueueMetrics } from './types'
import { normalizeHash } from '@stacksjs/bun-queue'
import { JobStatus } from './types'

export type ApiRouteHandler = (req: Request) => Response | Promise<Response>

const defaultConfig: Required<Pick<DashboardConfig, 'port' | 'host' | 'refreshInterval'>> = {
  port: 4400,
  host: 'localhost',
  refreshInterval: 5000,
}

const VALID_JOB_STATUSES = new Set<string>(['all', 'waiting', 'active', 'completed', 'failed', 'delayed', 'paused'])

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

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function formatTimestamp(ts?: number): string {
  if (!ts) return ''
  return new Date(ts).toISOString().replace('T', ' ').replace(/\.\d+Z$/, '')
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
      pendingJobs: (counts.waiting || 0) + (counts.delayed || 0),
      activeJobs: counts.active || 0,
      completedJobs: counts.completed || 0,
      failedJobs: counts.failed || 0,
    }
  }))
}

async function fetchQueueMetricsReal(config: DashboardConfig): Promise<QueueMetrics[]> {
  const queues = getQueuesFromConfig(config)
  return Promise.all(queues.map(async (q: any): Promise<QueueMetrics> => {
    const counts = (await q.getJobCounts()) as Record<string, number>
    const metrics = await q.getMetrics()
    const isPaused = await isQueuePausedFlag(q, counts)
    const total = (counts.completed || 0) + (counts.failed || 0)
    const errorRate = total > 0 ? ((counts.failed || 0) / total) * 100 : 0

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
      avgProcessingTime: 0,
    }
  }))
}

async function fetchQueueByIdReal(config: DashboardConfig, id: string): Promise<Queue | undefined> {
  const queues = getQueuesFromConfig(config)
  const q = queues.find((candidate: any) => String(candidate.name) === id)
  if (!q) return undefined

  const counts = (await q.getJobCounts()) as Record<string, number>
  const total = sumJobCounts(counts)
  const isPaused = await isQueuePausedFlag(q, counts)

  return {
    id: String(q.name),
    name: String(q.name),
    status: deriveQueueStatus(counts, isPaused),
    jobCount: total,
    pendingJobs: (counts.waiting || 0) + (counts.delayed || 0),
    activeJobs: counts.active || 0,
    completedJobs: counts.completed || 0,
    failedJobs: counts.failed || 0,
  }
}

function mapJobToJobData(job: any, queueName: string): JobData {
  let status: string = JobStatus.WAITING
  if (job.finishedOn && job.failedReason) status = JobStatus.FAILED
  else if (job.finishedOn) status = JobStatus.COMPLETED
  else if (job.processedOn) status = JobStatus.ACTIVE
  else if (job.delay && job.delay > 0) status = JobStatus.DELAYED

  const duration = (job.finishedOn && job.processedOn)
    ? Math.max(0, job.finishedOn - job.processedOn)
    : undefined

  return {
    id: String(job.id),
    name: String(job.name || queueName),
    queue: queueName,
    status,
    data: job.data !== null && typeof job.data === 'object' ? job.data : { value: job.data },
    result: job.returnvalue,
    error: job.failedReason,
    attempts: Number(job.attemptsMade || 0),
    maxAttempts: Number(job.opts?.attempts || 1),
    createdAt: formatTimestamp(job.timestamp),
    processedAt: formatTimestamp(job.processedOn),
    completedAt: status === JobStatus.COMPLETED ? formatTimestamp(job.finishedOn) : undefined,
    failedAt: status === JobStatus.FAILED ? formatTimestamp(job.finishedOn) : undefined,
    duration,
  }
}

async function fetchJobsReal(config: DashboardConfig, queueFilter?: string, statusFilter?: string): Promise<JobData[]> {
  if (statusFilter && !VALID_JOB_STATUSES.has(statusFilter)) {
    throw new InvalidRequestError(`Invalid job status filter: "${statusFilter}"`, 400)
  }

  const queues = getQueuesFromConfig(config)
  const filtered = queueFilter
    ? queues.filter((q: any) => String(q.name) === queueFilter || String(q.name).toLowerCase().includes(queueFilter.toLowerCase()))
    : queues

  const statuses: string[] = (statusFilter && statusFilter !== 'all')
    ? [statusFilter]
    : ['waiting', 'active', 'completed', 'failed', 'delayed', 'paused']

  const allJobs: JobData[] = []
  const seen = new Set<string>()

  for (const q of filtered) {
    for (const status of statuses) {
      try {
        const jobs = await q.getJobs(status as any, 0, 99)
        for (const j of jobs) {
          const dedupKey = `${q.name}:${j.id}`
          if (seen.has(dedupKey)) continue
          seen.add(dedupKey)
          allJobs.push(mapJobToJobData(j, String(q.name)))
        }
      }
      catch {
        // status may not exist on queue
      }
    }
  }

  return allJobs.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))
}

async function fetchJobByIdReal(config: DashboardConfig, id: string): Promise<JobData | undefined> {
  const queues = getQueuesFromConfig(config)
  for (const q of queues) {
    try {
      const job = await q.getJob(id)
      if (job) return mapJobToJobData(job, String(q.name))
    }
    catch {
      // try next queue
    }
  }
  return undefined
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
    const groups: JobGroup[] = []

    for (const groupName of groupNames) {
      const members = (await client.send('SMEMBERS', [`${prefix}:group:${groupName}`])) as string[]
      let activeJobs = 0
      let waitingJobs = 0
      let completedJobs = 0
      let failedJobs = 0

      for (const qName of members || []) {
        const q = queueMap.get(qName)
        if (!q) continue
        const counts = (await q.getJobCounts()) as Record<string, number>
        activeJobs += counts.active || 0
        waitingJobs += (counts.waiting || 0) + (counts.delayed || 0)
        completedJobs += counts.completed || 0
        failedJobs += counts.failed || 0
      }

      const nowIso = formatTimestamp(Date.now())
      groups.push({
        id: groupName,
        name: groupName,
        jobCount: activeJobs + waitingJobs + completedJobs + failedJobs,
        activeJobs,
        waitingJobs,
        completedJobs,
        failedJobs,
        createdAt: nowIso,
        updatedAt: nowIso,
      })
    }

    return groups
  }
  catch {
    return []
  }
}

async function fetchGroupJobsReal(config: DashboardConfig, groupId: string): Promise<JobData[]> {
  const queues = getQueuesFromConfig(config)
  if (queues.length === 0) return []

  const firstQueue = queues[0]
  const client = firstQueue.redisClient
  const prefix = firstQueue.prefix || 'queue'

  try {
    const members = (await client.send('SMEMBERS', [`${prefix}:group:${groupId}`])) as string[]
    if (!members || members.length === 0) return []

    const memberSet = new Set(members)
    const groupQueues = queues.filter((q: any) => memberSet.has(String(q.name)))
    const jobs: JobData[] = []

    for (const q of groupQueues) {
      for (const status of ['waiting', 'active', 'completed', 'failed', 'delayed']) {
        const list = await q.getJobs(status as any, 0, 49)
        jobs.push(...list.map((j: any) => mapJobToJobData(j, String(q.name))))
      }
    }
    return jobs
  }
  catch {
    return []
  }
}

async function fetchBatchesReal(config: DashboardConfig): Promise<Batch[]> {
  const queues = getQueuesFromConfig(config)
  const batches: Batch[] = []

  for (const q of queues) {
    try {
      const batchIds = (await q.redisClient.send('SMEMBERS', [`${q.keyPrefix}:batches`])) as string[]
      if (!batchIds || batchIds.length === 0) continue

      for (const batchId of batchIds) {
        const raw = await q.redisClient.send('HGETALL', [`${q.keyPrefix}:batch:${batchId}`])
        const data = normalizeHash(raw)
        if (!data) continue

        const jobIds = (await q.redisClient.send('LRANGE', [`${q.keyPrefix}:batch:${batchId}:jobs`, '0', '-1'])) as string[]
        const totalJobs = Number.parseInt(data.totalJobs || String(jobIds?.length || 0), 10) || 0
        const progress = Number.parseInt(data.progress || '0', 10) || 0
        const status = data.status || 'waiting'
        const processedJobs = status === 'completed' ? totalJobs : Math.round((progress / 100) * totalJobs)
        const pendingJobs = Math.max(0, totalJobs - processedJobs)
        const failedJobs = status === 'failed' ? Math.max(1, totalJobs - processedJobs) : 0

        batches.push({
          id: batchId,
          name: data.name || batchId,
          totalJobs,
          pendingJobs,
          processedJobs,
          failedJobs,
          progress,
          status,
          createdAt: formatTimestamp(Number.parseInt(data.timestamp || '0', 10) || undefined),
          finishedAt: data.finishedAt ? formatTimestamp(Number.parseInt(data.finishedAt, 10)) : undefined,
        })
      }
    }
    catch {
      // ignore per-queue batch scan error
    }
  }

  return batches
}

async function fetchBatchJobsReal(config: DashboardConfig, batchId: string): Promise<JobData[]> {
  const queues = getQueuesFromConfig(config)
  for (const q of queues) {
    try {
      const jobIds = (await q.redisClient.send('LRANGE', [`${q.keyPrefix}:batch:${batchId}:jobs`, '0', '-1'])) as string[]
      if (jobIds && jobIds.length > 0) {
        const hydrated = await Promise.all(jobIds.map((id: string) => q.getJob(id)))
        return hydrated.filter(Boolean).map((j: any) => mapJobToJobData(j, String(q.name)))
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
  let totalJobs = 0
  let activeJobs = 0
  let completedJobs = 0
  let failedJobs = 0
  let totalQueues = 0
  let totalThroughput = 0

  for (const q of queues) {
    const counts = (await q.getJobCounts()) as Record<string, number>
    totalJobs += sumJobCounts(counts)
    activeJobs += counts.active || 0
    completedJobs += counts.completed || 0
    failedJobs += counts.failed || 0
    if ((counts.active || 0) > 0 || (counts.waiting || 0) > 0) totalQueues += 1

    const metrics = await q.getMetrics()
    if (metrics?.processedRate) totalThroughput += Number(metrics.processedRate)
  }

  return {
    totalQueues,
    totalJobs,
    activeJobs,
    completedJobs,
    failedJobs,
    throughputPerMinute: Math.round(totalThroughput),
    avgLatency: 0,
    uptime: Math.floor(process.uptime()),
  }
}

async function fetchMetricsReal(config: DashboardConfig, timeRange: string, queueFilter?: string): Promise<MetricsData> {
  const queues = getQueuesFromConfig(config)
  const targetQueues = queueFilter
    ? queues.filter((q: any) => String(q.name) === queueFilter || String(q.name).toLowerCase().includes(queueFilter.toLowerCase()))
    : queues

  const dataPoints = timeRange === '24h' ? 24 : timeRange === '7d' ? 7 : 30

  // Metrics stores newest-first; reverse each queue's series to chronological (oldest-first)
  const aggregatedCompleted = new Array<number>(dataPoints).fill(0)
  const aggregatedFailed = new Array<number>(dataPoints).fill(0)

  for (const q of targetQueues) {
    const metrics = await q.getMetrics()
    if (!metrics) continue

    const completedChrono = [...((metrics.completed as number[]) || [])].reverse().slice(-dataPoints)
    const failedChrono = [...((metrics.failed as number[]) || [])].reverse().slice(-dataPoints)

    const cOffset = dataPoints - completedChrono.length
    for (let i = 0; i < completedChrono.length; i++) {
      aggregatedCompleted[cOffset + i] += Number(completedChrono[i] || 0)
    }

    const fOffset = dataPoints - failedChrono.length
    for (let i = 0; i < failedChrono.length; i++) {
      aggregatedFailed[fOffset + i] += Number(failedChrono[i] || 0)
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

  const errorRate = aggregatedFailed.map((f, i) => {
    const total = aggregatedCompleted[i] + f
    return total > 0 ? Math.round((f / total) * 10000) / 100 : 0
  })

  return {
    throughput: aggregatedCompleted,
    latency: new Array<number>(dataPoints).fill(0),
    errorRate,
    timestamps,
  }
}

export async function retryJobById(config: DashboardConfig, id: string): Promise<boolean> {
  if (!hasRealQueues(config)) {
    return mockJobs.some(j => j.id === id)
  }

  const queues = getQueuesFromConfig(config)
  for (const q of queues) {
    const job = await q.getJob(id)
    if (job) {
      const retried = await q.retryJob(id)
      return Boolean(retried)
    }
  }
  return false
}

export async function deleteJobById(config: DashboardConfig, id: string): Promise<boolean> {
  if (!hasRealQueues(config)) {
    return mockJobs.some(j => j.id === id)
  }

  const queues = getQueuesFromConfig(config)
  for (const q of queues) {
    const job = await q.getJob(id)
    if (job) {
      await q.removeJob(id)
      return true
    }
  }
  return false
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
  { id: 'job_1a2b3c', name: 'Send Welcome Email', status: JobStatus.COMPLETED, queue: 'Email Queue', createdAt: '2026-01-15 09:15:22', processedAt: '2026-01-15 09:15:30', completedAt: '2026-01-15 09:15:45', data: { recipient: 'john.doe@example.com', template: 'welcome_template' }, attempts: 1, maxAttempts: 3, duration: 23000 },
  { id: 'job_2b3c4d', name: 'Send Password Reset', status: JobStatus.ACTIVE, queue: 'Email Queue', createdAt: '2026-01-15 11:42:10', processedAt: '2026-01-15 11:42:15', data: { recipient: 'sarah.smith@example.com', template: 'password_reset' }, attempts: 1, maxAttempts: 3 },
  { id: 'job_3c4d5e', name: 'Process Profile Picture', status: JobStatus.ACTIVE, queue: 'Image Processing', createdAt: '2026-01-15 10:30:00', processedAt: '2026-01-15 10:30:12', data: { user_id: 'user_789', file_size: '2.4MB' }, attempts: 1, maxAttempts: 3 },
  { id: 'job_4d5e6f', name: 'Process Product Images', status: JobStatus.WAITING, queue: 'Image Processing', createdAt: '2026-01-15 11:05:30', data: { product_id: 'prod_456', image_count: 5 }, attempts: 0, maxAttempts: 3 },
  { id: 'job_5e6f7g', name: 'Import Customer Data', status: JobStatus.WAITING, queue: 'Data Import', createdAt: '2026-01-15 11:45:00', data: { source: 'CSV Upload', records: 1250 }, attempts: 0, maxAttempts: 3 },
  { id: 'job_6f7g8h', name: 'Generate Monthly Report', status: JobStatus.FAILED, queue: 'Report Generation', createdAt: '2026-01-14 23:00:00', processedAt: '2026-01-14 23:00:05', failedAt: '2026-01-14 23:05:30', error: 'Database connection timeout', data: { report_type: 'financial' }, attempts: 3, maxAttempts: 3, duration: 330000 },
  { id: 'job_7g8h9i', name: 'Send Push Notification', status: JobStatus.COMPLETED, queue: 'Push Notifications', createdAt: '2026-01-15 08:30:00', processedAt: '2026-01-15 08:30:01', completedAt: '2026-01-15 08:30:05', data: { user_ids: ['user_123', 'user_456'] }, attempts: 1, maxAttempts: 3, duration: 4000 },
  { id: 'job_8h9i0j', name: 'Daily Database Backup', status: JobStatus.ACTIVE, queue: 'Database Backup', createdAt: '2026-01-15 02:00:00', processedAt: '2026-01-15 02:00:05', data: { database: 'production', size: '4.2GB' }, attempts: 1, maxAttempts: 3 },
]

const mockJobGroups: JobGroup[] = [
  { id: 'group_email_campaigns', name: 'Email Campaigns', jobCount: 124, activeJobs: 3, waitingJobs: 21, completedJobs: 98, failedJobs: 2, createdAt: '2026-01-01 08:30:45', updatedAt: '2026-01-15 14:22:33' },
  { id: 'group_data_imports', name: 'Data Imports', jobCount: 56, activeJobs: 1, waitingJobs: 12, completedJobs: 42, failedJobs: 1, createdAt: '2026-01-05 11:15:22', updatedAt: '2026-01-15 09:45:12' },
  { id: 'group_media_processing', name: 'Media Processing', jobCount: 87, activeJobs: 5, waitingJobs: 18, completedJobs: 62, failedJobs: 2, createdAt: '2026-01-08 15:40:10', updatedAt: '2026-01-15 16:30:45' },
]

const mockBatches: Batch[] = [
  { id: 'batch_1', name: 'Email Campaign', totalJobs: 500, pendingJobs: 45, processedJobs: 448, failedJobs: 7, progress: 91, status: 'processing', createdAt: '2026-01-15 08:00:00' },
  { id: 'batch_2', name: 'Image Migration v2', totalJobs: 1200, pendingJobs: 0, processedJobs: 1195, failedJobs: 5, progress: 100, status: 'completed', createdAt: '2026-01-14 22:00:00', finishedAt: '2026-01-15 04:30:00' },
  { id: 'batch_3', name: 'Report Generation', totalJobs: 12, pendingJobs: 0, processedJobs: 10, failedJobs: 2, progress: 100, status: 'completed_with_failures', createdAt: '2026-01-14 10:00:00', finishedAt: '2026-01-14 10:45:00' },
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

export async function fetchJobs(config: DashboardConfig, queue?: string, status?: string): Promise<JobData[]> {
  if (status && !VALID_JOB_STATUSES.has(status)) {
    throw new InvalidRequestError(`Invalid job status filter: "${status}"`, 400)
  }
  if (hasRealQueues(config)) return fetchJobsReal(config, queue, status)

  let filtered = mockJobs
  if (queue) {
    const matchedQueue = mockQueues.find(q => q.id === queue)
    const targetName = matchedQueue ? matchedQueue.name : queue
    filtered = filtered.filter(j => j.queue === targetName || j.queue.toLowerCase().includes(targetName.toLowerCase()))
  }
  if (status && status !== 'all') {
    filtered = filtered.filter(j => j.status === status)
  }
  return filtered
}

export async function fetchJobById(config: DashboardConfig, id: string): Promise<JobData | undefined> {
  if (hasRealQueues(config)) return fetchJobByIdReal(config, id)
  return mockJobs.find(j => j.id === id)
}

export async function fetchJobGroups(config: DashboardConfig): Promise<JobGroup[]> {
  if (hasRealQueues(config)) return fetchJobGroupsReal(config)
  return mockJobGroups
}

export async function fetchJobGroupById(config: DashboardConfig, id: string): Promise<JobGroup | undefined> {
  const groups = await fetchJobGroups(config)
  return groups.find(g => g.id === id)
}

export async function fetchJobGroupJobs(config: DashboardConfig, id: string): Promise<JobData[]> {
  if (hasRealQueues(config)) return fetchGroupJobsReal(config, id)
  return mockJobs.slice(0, 3)
}

export async function fetchBatches(config: DashboardConfig): Promise<Batch[]> {
  if (hasRealQueues(config)) return fetchBatchesReal(config)
  return mockBatches
}

export async function fetchBatchById(config: DashboardConfig, id: string): Promise<Batch | undefined> {
  const batches = await fetchBatches(config)
  return batches.find(b => b.id === id)
}

export async function fetchBatchJobs(config: DashboardConfig, id: string): Promise<JobData[]> {
  if (hasRealQueues(config)) return fetchBatchJobsReal(config, id)
  return mockJobs.slice(0, 4)
}

export async function fetchDependencyGraph(config: DashboardConfig): Promise<JobDependencyGraph> {
  if (!hasRealQueues(config)) {
    return mockDependencyGraph
  }

  const queues = getQueuesFromConfig(config)
  const nodesMap = new Map<string, { id: string, name: string, status: string }>()
  const links: Array<{ source: string, target: string }> = []

  for (const q of queues) {
    for (const status of ['waiting', 'active', 'completed', 'failed', 'delayed']) {
      try {
        const jobs = await q.getJobs(status as any, 0, 49)
        for (const job of jobs) {
          if (nodesMap.size >= 100) break
          const mapped = mapJobToJobData(job, String(q.name))
          nodesMap.set(mapped.id, { id: mapped.id, name: mapped.name, status: mapped.status })

          const deps: string[] = Array.isArray(job.dependencies) ? job.dependencies : []
          for (const depId of deps) {
            links.push({ source: String(depId), target: mapped.id })
          }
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

function errorResponse(err: unknown): Response {
  if (err instanceof InvalidRequestError) {
    return Response.json({ error: err.message }, { status: err.statusCode })
  }
  const message = err instanceof Error ? err.message : 'Internal server error'
  return Response.json({ error: message }, { status: 500 })
}

export function createApiRoutes(config: DashboardConfig): Record<string, ApiRouteHandler> {
  const resolvedConfig = resolveConfig(config)
  const wsPort = resolvedConfig.broadcastPort === false ? null : (resolvedConfig.broadcastPort ?? 6001)
  const wsHost = resolvedConfig.host === '0.0.0.0' ? 'localhost' : resolvedConfig.host

  return {
    '/api/config': (): Response => {
      return Response.json({
        wsUrl: wsPort !== null ? `ws://${wsHost}:${wsPort}/ws` : null,
        refreshInterval: resolvedConfig.refreshInterval,
      })
    },
    '/api/stats': async (): Promise<Response> => {
      try {
        return Response.json(await fetchDashboardStats(resolvedConfig))
      }
      catch (err) {
        return errorResponse(err)
      }
    },
    '/api/queues': async (): Promise<Response> => {
      try {
        return Response.json(await fetchQueues(resolvedConfig))
      }
      catch (err) {
        return errorResponse(err)
      }
    },
    '/api/queues/metrics': async (): Promise<Response> => {
      try {
        return Response.json(await fetchQueueMetrics(resolvedConfig))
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
        return Response.json(await fetchJobs(resolvedConfig, queue, status))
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
  }
}
