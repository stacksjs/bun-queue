import type { Server, ServerWebSocket } from 'bun'
import type { AuthConfig, DashboardConfig } from './types'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import stxConfig from '../config/stx'
import {
  addJobToQueue,
  bulkDeleteJobs,
  bulkRetryJobs,
  cleanQueueById,
  clearDlq,
  createApiRoutes,
  deleteCronSchedule,
  deleteJobById,
  emptyQueueById,
  errorResponse,
  fetchBatchById,
  fetchBatchJobs,
  fetchDlqJobs,
  fetchJobById,
  fetchJobGroupById,
  fetchJobGroupJobs,
  fetchQueueById,
  getQueuesFromConfig,
  InvalidRequestError,
  pauseCronSchedule,
  pauseQueueById,
  removeDlqJob,
  republishDlqJob,
  resolveConfig,
  resolveWsUrl,
  resumeCronSchedule,
  resumeQueueById,
  retryJobById,
} from './api'

export type RequestHandler = (req: Request) => Response | Promise<Response>

export interface BroadcastTarget {
  broadcast: (channel: string, event: string, data?: unknown) => void
}

export interface DashboardServerHandle {
  server: Server<WsSocketData>
  port: number
  host: string
  wsUrl: string | null
  broadcast: BroadcastTarget | null
  close: () => Promise<void>
}

export interface WsSocketData {
  ip: string
  channels: Set<string>
}

const packageRoot = resolve(import.meta.dir, '..')
const pagesDir = resolve(packageRoot, 'pages')
const componentsDir = resolve(packageRoot, 'components')
const partialsDir = resolve(packageRoot, 'partials')
const layoutsDir = resolve(pagesDir, 'layouts')
const storesDir = resolve(packageRoot, 'stores')

const MAX_WS_CHANNELS_PER_SOCKET = 50
const MAX_WS_CHANNEL_LENGTH = 128
const MAX_WS_CONNECTIONS_PER_IP = 20
const WS_TOKEN_TTL_MS = 5 * 60 * 1000
const MAX_WS_TOKENS = 1000
const VALID_CHANNEL_RE = /^[a-zA-Z0-9._:-]{1,128}$/

const CSP_HEADER = [
  'default-src \'self\'',
  'script-src \'self\' \'unsafe-inline\' \'unsafe-eval\' https://cdn.jsdelivr.net',
  'style-src \'self\' \'unsafe-inline\'',
  'img-src \'self\' data:',
  'connect-src \'self\' ws: wss:',
  'frame-ancestors \'none\'',
].join('; ')

// ---------------------------------------------------------------------------
// Security Primitives
// ---------------------------------------------------------------------------

/**
 * Constant-time string comparison without length-oracle leakage (SHA-256 digest).
 */
function safeEqual(a: string, b: string): boolean {
  const hashA = createHash('sha256').update(a, 'utf8').digest()
  const hashB = createHash('sha256').update(b, 'utf8').digest()
  return timingSafeEqual(hashA, hashB)
}

export function validateAuthConfig(auth?: AuthConfig): void {
  if (auth?.enabled && (!auth.password || auth.password.length === 0)) {
    throw new Error('Dashboard authentication is enabled but no password was configured. Set auth.password or DASHBOARD_AUTH_PASS.')
  }
}

function unauthorizedResponse(message: string): Response {
  return new Response(JSON.stringify({ error: message }), {
    status: 401,
    headers: {
      'Content-Type': 'application/json',
      'WWW-Authenticate': 'Basic realm="bun-queue-dashboard"',
      'Cache-Control': 'no-store',
    },
  })
}

/**
 * Verify optional HTTP Basic authentication with constant-time credential comparison.
 */
export function checkRequestAuth(req: Request, auth?: AuthConfig): Response | null {
  if (!auth?.enabled) return null

  const expectedUser = auth.username || ''
  const expectedPass = auth.password || ''
  if (!expectedPass) {
    return unauthorizedResponse('Dashboard authentication is misconfigured')
  }

  const header = req.headers.get('authorization') || ''
  if (!header.startsWith('Basic ')) {
    return unauthorizedResponse('Authentication required')
  }

  try {
    const decoded = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8')
    const sep = decoded.indexOf(':')
    if (sep === -1) {
      return unauthorizedResponse('Invalid credentials')
    }
    const user = decoded.slice(0, sep)
    const pass = decoded.slice(sep + 1)
    if (!safeEqual(user, expectedUser) || !safeEqual(pass, expectedPass)) {
      return unauthorizedResponse('Invalid credentials')
    }
    return null
  }
  catch {
    return unauthorizedResponse('Invalid authorization header')
  }
}

/**
 * Guard mutating HTTP requests against cross-origin CSRF.
 */
export function checkSameOrigin(req: Request): Response | null {
  const reqUrl = new URL(req.url)
  const secFetchSite = req.headers.get('sec-fetch-site')
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    return Response.json({ error: 'Cross-site mutation rejected' }, { status: 403 })
  }

  const origin = req.headers.get('origin')
  if (origin) {
    try {
      const originUrl = new URL(origin)
      if (originUrl.origin !== reqUrl.origin) {
        return Response.json({ error: 'Cross-origin mutation rejected' }, { status: 403 })
      }
      return null
    }
    catch {
      return Response.json({ error: 'Invalid Origin header' }, { status: 403 })
    }
  }

  const referer = req.headers.get('referer')
  if (referer) {
    try {
      const refererUrl = new URL(referer)
      if (refererUrl.origin !== reqUrl.origin) {
        return Response.json({ error: 'Cross-origin referer rejected' }, { status: 403 })
      }
      return null
    }
    catch {
      return Response.json({ error: 'Invalid Referer header' }, { status: 403 })
    }
  }

  // Allow explicit non-browser API clients sending Authorization or X-Requested-With,
  // or browsers with explicit same-origin/none Sec-Fetch-Site.
  if (secFetchSite === 'same-origin' || secFetchSite === 'none') return null
  if (req.headers.get('x-requested-with') || req.headers.get('authorization')) return null

  return Response.json({ error: 'Missing origin verification header' }, { status: 403 })
}

/**
 * Attach defense-in-depth security headers to every HTTP response.
 */
export function withSecurityHeaders(res: Response, isApi: boolean): Response {
  const headers = new Headers(res.headers)
  headers.set('X-Frame-Options', 'DENY')
  headers.set('X-Content-Type-Options', 'nosniff')
  headers.set('Referrer-Policy', 'no-referrer')
  headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()')
  if (!headers.has('Content-Security-Policy')) {
    headers.set('Content-Security-Policy', CSP_HEADER)
  }
  if (isApi) {
    headers.set('Cache-Control', 'no-store')
  }
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  })
}

class SlidingWindowRateLimiter {
  private readonly buckets = new Map<string, number[]>()
  private readonly windowMs: number
  private readonly maxHits: number

  constructor(windowMs: number, maxHits: number) {
    this.windowMs = windowMs
    this.maxHits = maxHits
  }

  check(key: string): boolean {
    const now = Date.now()
    const cutoff = now - this.windowMs
    const list = (this.buckets.get(key) || []).filter(ts => ts > cutoff)
    if (list.length >= this.maxHits) {
      this.buckets.set(key, list)
      return false
    }
    list.push(now)
    this.buckets.set(key, list)

    if (this.buckets.size > 1000) {
      for (const [k, timestamps] of this.buckets) {
        const active = timestamps.filter(ts => ts > cutoff)
        if (active.length === 0) this.buckets.delete(k)
        else this.buckets.set(k, active)
      }
    }
    return true
  }
}

class WsTokenStore {
  private readonly tokens = new Map<string, number>()

  mint(): string {
    this.prune()
    const token = randomBytes(32).toString('hex')
    this.tokens.set(token, Date.now() + WS_TOKEN_TTL_MS)
    if (this.tokens.size > MAX_WS_TOKENS) {
      const firstKey = this.tokens.keys().next().value
      if (firstKey) this.tokens.delete(firstKey)
    }
    return token
  }

  verify(candidate: string): boolean {
    if (!candidate) return false
    this.prune()
    const expiresAt = this.tokens.get(candidate)
    if (!expiresAt || expiresAt < Date.now()) {
      this.tokens.delete(candidate)
      return false
    }
    return true
  }

  private prune(): void {
    const now = Date.now()
    for (const [token, expiresAt] of this.tokens) {
      if (expiresAt < now) this.tokens.delete(token)
    }
  }
}

// ---------------------------------------------------------------------------
// Single-Port WebSocket Hub (compatible with STX useWebSocket AND event protocol)
// ---------------------------------------------------------------------------

export class DashboardWsHub implements BroadcastTarget {
  private readonly sockets = new Set<ServerWebSocket<WsSocketData>>()
  private readonly connectionsByIp = new Map<string, number>()

  canAccept(ip: string): boolean {
    return (this.connectionsByIp.get(ip) || 0) < MAX_WS_CONNECTIONS_PER_IP
  }

  onOpen(ws: ServerWebSocket<WsSocketData>): void {
    this.sockets.add(ws)
    const ip = ws.data.ip
    this.connectionsByIp.set(ip, (this.connectionsByIp.get(ip) || 0) + 1)
    try {
      ws.send(JSON.stringify({ type: 'connected', event: 'connected', timestamp: Date.now() }))
    }
    catch {
      // ignore send errors on immediately closed sockets
    }
  }

  onClose(ws: ServerWebSocket<WsSocketData>): void {
    this.sockets.delete(ws)
    const ip = ws.data.ip
    const current = this.connectionsByIp.get(ip) || 0
    if (current <= 1) this.connectionsByIp.delete(ip)
    else this.connectionsByIp.set(ip, current - 1)
  }

  onMessage(ws: ServerWebSocket<WsSocketData>, raw: string | Buffer): void {
    try {
      const text = typeof raw === 'string' ? raw : raw.toString('utf8')
      const msg = JSON.parse(text) as Record<string, any>
      const action = typeof msg.type === 'string'
        ? msg.type
        : typeof msg.event === 'string'
          ? msg.event
          : ''

      if (action === 'ping') {
        ws.send(JSON.stringify({ type: 'pong', event: 'pong', timestamp: Date.now() }))
        return
      }

      if (action === 'subscribe' || action === 'unsubscribe') {
        const channel = typeof msg.channel === 'string'
          ? msg.channel
          : typeof msg.data?.channel === 'string'
            ? msg.data.channel
            : ''
        if (!channel || channel.length > MAX_WS_CHANNEL_LENGTH || !VALID_CHANNEL_RE.test(channel)) {
          return
        }
        if (action === 'subscribe') {
          if (ws.data.channels.size < MAX_WS_CHANNELS_PER_SOCKET) {
            ws.data.channels.add(channel)
            ws.send(JSON.stringify({ type: 'subscribed', event: 'subscribed', channel, timestamp: Date.now() }))
          }
        }
        else {
          ws.data.channels.delete(channel)
          ws.send(JSON.stringify({ type: 'unsubscribed', event: 'unsubscribed', channel, timestamp: Date.now() }))
        }
      }
    }
    catch {
      // ignore malformed messages
    }
  }

  broadcast(channel: string, event: string, data?: unknown): void {
    if (this.sockets.size === 0) return
    const payload = JSON.stringify({
      type: event,
      event,
      channel,
      data: data ?? {},
      timestamp: Date.now(),
    })
    for (const ws of this.sockets) {
      if (!ws.data.channels.has(channel)) continue
      try {
        ws.send(payload)
      }
      catch {
        this.onClose(ws)
      }
    }
  }

  closeAll(): void {
    for (const ws of Array.from(this.sockets)) {
      try {
        ws.close(1001, 'Server shutting down')
      }
      catch {
        // ignore close error
      }
    }
    this.sockets.clear()
    this.connectionsByIp.clear()
  }
}

// ---------------------------------------------------------------------------
// Request Routing & Dynamic CRUD Endpoints
// ---------------------------------------------------------------------------

function safeDecodeParam(raw: string): string | null {
  try {
    return decodeURIComponent(raw)
  }
  catch {
    return null
  }
}

async function parseJsonBody(req: Request): Promise<Record<string, any>> {
  const text = await req.text()
  if (!text.trim()) return {}
  try {
    const parsed = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new InvalidRequestError('Request body must be a JSON object', 400)
    }
    return parsed as Record<string, any>
  }
  catch (err) {
    if (err instanceof InvalidRequestError) throw err
    throw new InvalidRequestError('Invalid JSON request body', 400)
  }
}

function parsePaginationQuery(url: URL): { limit?: number, offset?: number, includeData?: boolean } {
  const rawLimit = url.searchParams.get('limit')
  const rawOffset = url.searchParams.get('offset')
  const includeData = url.searchParams.get('includeData') !== 'false'
  let limit: number | undefined
  let offset: number | undefined
  if (rawLimit !== null) {
    const n = Number.parseInt(rawLimit, 10)
    if (!Number.isInteger(n) || n < 1) throw new InvalidRequestError('Invalid limit parameter', 400)
    limit = Math.min(n, 100)
  }
  if (rawOffset !== null) {
    const n = Number.parseInt(rawOffset, 10)
    if (!Number.isInteger(n) || n < 0) throw new InvalidRequestError('Invalid offset parameter', 400)
    offset = n
  }
  return { limit, offset, includeData }
}

/**
 * Build the dashboard's JSON API handlers with authentication, origin validation,
 * proper URL decoding, security headers, and full operational CRUD endpoints.
 */
export function dashboardRequestHandlers(
  config: DashboardConfig,
  internalOpts: { mintWsToken?: () => string | null } = {},
): {
  routes: Record<string, RequestHandler>
  onRequest: (req: Request) => Response | Promise<Response> | null
} {
  const resolved = resolveConfig(config)
  validateAuthConfig(resolved.auth)
  const api = createApiRoutes(resolved, { mintWsToken: internalOpts.mintWsToken })

  const routes: Record<string, RequestHandler> = Object.fromEntries(
    Object.entries(api).map(([path, handler]) => [
      path,
      async (req: Request): Promise<Response> => {
        const authErr = checkRequestAuth(req, resolved.auth)
        if (authErr) return withSecurityHeaders(authErr, true)
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          return withSecurityHeaders(Response.json({ error: 'Method not allowed' }, { status: 405 }), true)
        }
        return withSecurityHeaders(await handler(req), true)
      },
    ]),
  )

  const handleDynamicApi = async (req: Request, url: URL): Promise<Response | null> => {
    const { pathname } = url
    const notFound = (what: string): Response => Response.json({ error: `${what} not found` }, { status: 404 })
    const badRequest = (msg: string): Response => Response.json({ error: msg }, { status: 400 })
    const methodNotAllowed = (): Response => Response.json({ error: 'Method not allowed' }, { status: 405 })

    // POST /api/jobs/bulk-retry
    if (pathname === '/api/jobs/bulk-retry') {
      if (req.method !== 'POST') return methodNotAllowed()
      const csrfErr = checkSameOrigin(req)
      if (csrfErr) return csrfErr
      const body = await parseJsonBody(req)
      const items = Array.isArray(body.jobs)
        ? body.jobs
        : Array.isArray(body.ids)
          ? body.ids.map((id: string) => ({ id, queue: body.queue }))
          : null
      if (!items || items.length === 0) return badRequest('Provide a non-empty "ids" or "jobs" array')
      return Response.json(await bulkRetryJobs(resolved, items))
    }

    // POST /api/jobs/bulk-delete
    if (pathname === '/api/jobs/bulk-delete') {
      if (req.method !== 'POST') return methodNotAllowed()
      const csrfErr = checkSameOrigin(req)
      if (csrfErr) return csrfErr
      const body = await parseJsonBody(req)
      const items = Array.isArray(body.jobs)
        ? body.jobs
        : Array.isArray(body.ids)
          ? body.ids.map((id: string) => ({ id, queue: body.queue }))
          : null
      if (!items || items.length === 0) return badRequest('Provide a non-empty "ids" or "jobs" array')
      return Response.json(await bulkDeleteJobs(resolved, items))
    }

    // POST /api/jobs/:id/retry
    const jobRetry = pathname.match(/^\/api\/jobs\/([^/]+)\/retry$/)
    if (jobRetry) {
      if (req.method !== 'POST') return methodNotAllowed()
      const csrfErr = checkSameOrigin(req)
      if (csrfErr) return csrfErr
      const id = safeDecodeParam(jobRetry[1])
      if (!id) return badRequest('Invalid job ID encoding')
      const queueName = url.searchParams.get('queue') ?? undefined
      const ok = await retryJobById(resolved, id, queueName)
      return ok ? Response.json({ retried: true, id }) : notFound('Job')
    }

    // GET / DELETE /api/jobs/:id
    const jobMatch = pathname.match(/^\/api\/jobs\/([^/]+)$/)
    if (jobMatch) {
      const id = safeDecodeParam(jobMatch[1])
      if (!id) return badRequest('Invalid job ID encoding')
      const queueName = url.searchParams.get('queue') ?? undefined
      if (req.method === 'GET') {
        const found = await fetchJobById(resolved, id, queueName)
        return found ? Response.json(found) : notFound('Job')
      }
      if (req.method === 'DELETE') {
        const csrfErr = checkSameOrigin(req)
        if (csrfErr) return csrfErr
        const deleted = await deleteJobById(resolved, id, queueName)
        return deleted ? Response.json({ deleted: true, id }) : notFound('Job')
      }
      return methodNotAllowed()
    }

    // POST /api/queues/:id/dlq/:jobId/republish
    const dlqRepublish = pathname.match(/^\/api\/queues\/([^/]+)\/dlq\/([^/]+)\/republish$/)
    if (dlqRepublish) {
      if (req.method !== 'POST') return methodNotAllowed()
      const csrfErr = checkSameOrigin(req)
      if (csrfErr) return csrfErr
      const queueId = safeDecodeParam(dlqRepublish[1])
      const jobId = safeDecodeParam(dlqRepublish[2])
      if (!queueId || !jobId) return badRequest('Invalid queue or job ID encoding')
      const ok = await republishDlqJob(resolved, queueId, jobId)
      return ok ? Response.json({ republished: true, queue: queueId, id: jobId }) : notFound('DLQ job')
    }

    // DELETE /api/queues/:id/dlq/:jobId
    const dlqItem = pathname.match(/^\/api\/queues\/([^/]+)\/dlq\/([^/]+)$/)
    if (dlqItem) {
      if (req.method !== 'DELETE') return methodNotAllowed()
      const csrfErr = checkSameOrigin(req)
      if (csrfErr) return csrfErr
      const queueId = safeDecodeParam(dlqItem[1])
      const jobId = safeDecodeParam(dlqItem[2])
      if (!queueId || !jobId) return badRequest('Invalid queue or job ID encoding')
      const ok = await removeDlqJob(resolved, queueId, jobId)
      return ok ? Response.json({ deleted: true, queue: queueId, id: jobId }) : notFound('DLQ job')
    }

    // GET / DELETE /api/queues/:id/dlq
    const dlqList = pathname.match(/^\/api\/queues\/([^/]+)\/dlq$/)
    if (dlqList) {
      const queueId = safeDecodeParam(dlqList[1])
      if (!queueId) return badRequest('Invalid queue ID encoding')
      if (req.method === 'GET') {
        const { limit, offset } = parsePaginationQuery(url)
        return Response.json(await fetchDlqJobs(resolved, queueId, limit, offset))
      }
      if (req.method === 'DELETE') {
        const csrfErr = checkSameOrigin(req)
        if (csrfErr) return csrfErr
        const ok = await clearDlq(resolved, queueId)
        return ok ? Response.json({ cleared: true, queue: queueId }) : notFound('Queue')
      }
      return methodNotAllowed()
    }

    // POST /api/queues/:id/pause | resume | empty | clean | jobs
    const queueAction = pathname.match(/^\/api\/queues\/([^/]+)\/(pause|resume|empty|clean|jobs)$/)
    if (queueAction) {
      if (req.method !== 'POST') return methodNotAllowed()
      const csrfErr = checkSameOrigin(req)
      if (csrfErr) return csrfErr
      const queueId = safeDecodeParam(queueAction[1])
      const action = queueAction[2]
      if (!queueId) return badRequest('Invalid queue ID encoding')

      if (action === 'pause') {
        const ok = await pauseQueueById(resolved, queueId)
        return ok ? Response.json({ paused: true, queue: queueId }) : notFound('Queue')
      }
      if (action === 'resume') {
        const ok = await resumeQueueById(resolved, queueId)
        return ok ? Response.json({ resumed: true, queue: queueId }) : notFound('Queue')
      }
      if (action === 'empty') {
        const ok = await emptyQueueById(resolved, queueId)
        return ok ? Response.json({ emptied: true, queue: queueId }) : notFound('Queue')
      }
      if (action === 'clean') {
        const body = await parseJsonBody(req)
        const graceMs = typeof body.graceMs === 'number' ? body.graceMs : 0
        const status = ['completed', 'failed', 'delayed', 'waiting'].includes(body.status)
          ? body.status
          : 'completed'
        const res = await cleanQueueById(resolved, queueId, graceMs, status)
        return res ? Response.json({ queue: queueId, ...res }) : notFound('Queue')
      }
      if (action === 'jobs') {
        const body = await parseJsonBody(req)
        const created = await addJobToQueue(resolved, queueId, {
          name: typeof body.name === 'string' ? body.name : undefined,
          data: body.data ?? {},
          opts: body.opts && typeof body.opts === 'object' ? body.opts : undefined,
        })
        return created ? Response.json(created, { status: 201 }) : notFound('Queue')
      }
    }

    // GET /api/queues/:id
    const queueMatch = pathname.match(/^\/api\/queues\/([^/]+)$/)
    if (queueMatch && queueMatch[1] !== 'metrics') {
      if (req.method !== 'GET') return methodNotAllowed()
      const id = safeDecodeParam(queueMatch[1])
      if (!id) return badRequest('Invalid queue ID encoding')
      const found = await fetchQueueById(resolved, id)
      return found ? Response.json(found) : notFound('Queue')
    }

    // POST /api/schedules/:queue/:id/(pause|resume)
    const scheduleAction = pathname.match(/^\/api\/schedules\/([^/]+)\/([^/]+)\/(pause|resume)$/)
    if (scheduleAction) {
      if (req.method !== 'POST') return methodNotAllowed()
      const csrfErr = checkSameOrigin(req)
      if (csrfErr) return csrfErr
      const queueId = safeDecodeParam(scheduleAction[1])
      const scheduleId = safeDecodeParam(scheduleAction[2])
      if (!queueId || !scheduleId) return badRequest('Invalid schedule parameters')
      const ok = scheduleAction[3] === 'pause'
        ? await pauseCronSchedule(resolved, queueId, scheduleId)
        : await resumeCronSchedule(resolved, queueId, scheduleId)
      return ok ? Response.json({ ok: true, queue: queueId, id: scheduleId }) : notFound('Schedule')
    }

    // DELETE /api/schedules/:queue/:id
    const scheduleDelete = pathname.match(/^\/api\/schedules\/([^/]+)\/([^/]+)$/)
    if (scheduleDelete) {
      if (req.method !== 'DELETE') return methodNotAllowed()
      const csrfErr = checkSameOrigin(req)
      if (csrfErr) return csrfErr
      const queueId = safeDecodeParam(scheduleDelete[1])
      const scheduleId = safeDecodeParam(scheduleDelete[2])
      if (!queueId || !scheduleId) return badRequest('Invalid schedule parameters')
      const ok = await deleteCronSchedule(resolved, queueId, scheduleId)
      return ok ? Response.json({ deleted: true, queue: queueId, id: scheduleId }) : notFound('Schedule')
    }

    // GET /api/groups/:id/jobs
    const groupJobsMatch = pathname.match(/^\/api\/groups\/([^/]+)\/jobs$/)
    if (groupJobsMatch) {
      if (req.method !== 'GET') return methodNotAllowed()
      const id = safeDecodeParam(groupJobsMatch[1])
      if (!id) return badRequest('Invalid group ID encoding')
      const pageOpts = parsePaginationQuery(url)
      return Response.json(await fetchJobGroupJobs(resolved, id, pageOpts))
    }

    // GET /api/groups/:id
    const groupMatch = pathname.match(/^\/api\/groups\/([^/]+)$/)
    if (groupMatch) {
      if (req.method !== 'GET') return methodNotAllowed()
      const id = safeDecodeParam(groupMatch[1])
      if (!id) return badRequest('Invalid group ID encoding')
      const found = await fetchJobGroupById(resolved, id)
      return found ? Response.json(found) : notFound('Group')
    }

    // GET /api/batches/:id/jobs
    const batchJobsMatch = pathname.match(/^\/api\/batches\/([^/]+)\/jobs$/)
    if (batchJobsMatch) {
      if (req.method !== 'GET') return methodNotAllowed()
      const id = safeDecodeParam(batchJobsMatch[1])
      if (!id) return badRequest('Invalid batch ID encoding')
      const pageOpts = parsePaginationQuery(url)
      return Response.json(await fetchBatchJobs(resolved, id, pageOpts))
    }

    // GET /api/batches/:id
    const batchMatch = pathname.match(/^\/api\/batches\/([^/]+)$/)
    if (batchMatch) {
      if (req.method !== 'GET') return methodNotAllowed()
      const id = safeDecodeParam(batchMatch[1])
      if (!id) return badRequest('Invalid batch ID encoding')
      const found = await fetchBatchById(resolved, id)
      return found ? Response.json(found) : notFound('Batch')
    }

    return null
  }

  const onRequest = (req: Request): Response | Promise<Response> | null => {
    const url = new URL(req.url)

    // Enforce auth on ALL routes when enabled
    const authErr = checkRequestAuth(req, resolved.auth)
    if (authErr) return withSecurityHeaders(authErr, url.pathname.startsWith('/api/'))

    if (!url.pathname.startsWith('/api/')) {
      return null
    }

    return handleDynamicApi(req, url)
      .then(res => (res ? withSecurityHeaders(res, true) : null))
      .catch(err => withSecurityHeaders(errorResponse(err), true)) as Promise<Response>
  }

  return { routes, onRequest }
}

// ---------------------------------------------------------------------------
// Queue Event Relay (expanded with full lifecycle + dynamic attachment)
// ---------------------------------------------------------------------------

const QUEUE_EVENTS: Array<[event: string, name: string, dashboard: boolean]> = [
  ['jobAdded', 'job.added', true],
  ['jobCompleted', 'job.completed', true],
  ['jobFailed', 'job.failed', true],
  ['jobActive', 'job.active', true],
  ['jobProgress', 'job.progress', false],
  ['jobStalled', 'job.stalled', true],
  ['jobRemoved', 'job.removed', true],
  ['jobDelayed', 'job.delayed', true],
  ['jobRetried', 'job.retried', true],
  ['jobMovedToDeadLetter', 'job.dead_letter', true],
  ['jobRepublishedFromDeadLetter', 'job.republished', true],
]

/**
 * Relay each queue's job/batch/group/pause events to the dashboard WebSocket channels.
 * Returns a cleanup function that detaches every registered event listener.
 */
export function relayQueueEvents(broadcast: BroadcastTarget, queues: any[]): () => void {
  const detachFns: Array<() => void> = []

  for (const queue of queues) {
    if (!queue?.events) continue
    const name = String(queue.name)

    for (const [event, message, dashboard] of QUEUE_EVENTS) {
      const listener = (jobId: string, detail?: unknown): void => {
        const data: Record<string, unknown> = {
          id: jobId,
          jobId,
          queue: name,
          timestamp: Date.now(),
        }
        if (event === 'jobProgress') data.progress = detail
        if (event === 'jobDelayed' && typeof detail === 'number') data.delay = detail
        if (event === 'jobFailed') {
          data.error = detail instanceof Error ? detail.message : (typeof detail === 'string' ? detail : 'Job failed')
        }
        if (event === 'jobMovedToDeadLetter' && typeof detail === 'string') {
          data.reason = detail
        }
        broadcast.broadcast(`queue.${name}`, message, data)
        if (dashboard) {
          broadcast.broadcast('dashboard', message, data)
        }
      }
      queue.events.on(event, listener)
      detachFns.push(() => queue.events.off(event, listener))
    }

    const onQueuePaused = (): void => {
      const payload = { queue: name, status: 'paused', timestamp: Date.now() }
      broadcast.broadcast(`queue.${name}`, 'queue.paused', payload)
      broadcast.broadcast('dashboard', 'queue.paused', payload)
    }
    const onQueueResumed = (): void => {
      const payload = { queue: name, status: 'active', timestamp: Date.now() }
      broadcast.broadcast(`queue.${name}`, 'queue.resumed', payload)
      broadcast.broadcast('dashboard', 'queue.resumed', payload)
    }
    const onBatchAdded = (batchId: string, jobIds: string[]): void => {
      broadcast.broadcast('dashboard', 'batch.added', { batchId, jobCount: jobIds.length, queue: name, timestamp: Date.now() })
    }
    const onBatchCompleted = (batchId: string): void => {
      broadcast.broadcast('dashboard', 'batch.completed', { batchId, queue: name, timestamp: Date.now() })
    }
    const onBatchFailed = (batchId: string, err?: unknown): void => {
      broadcast.broadcast('dashboard', 'batch.failed', {
        batchId,
        queue: name,
        error: err instanceof Error ? err.message : undefined,
        timestamp: Date.now(),
      })
    }
    const onBatchProgress = (batchId: string, progress: number): void => {
      broadcast.broadcast('dashboard', 'batch.progress', { batchId, progress, queue: name, timestamp: Date.now() })
    }
    const onGroupCreated = (groupName: string): void => {
      broadcast.broadcast('dashboard', 'group.created', { group: groupName, queue: name, timestamp: Date.now() })
    }
    const onGroupRemoved = (groupName: string): void => {
      broadcast.broadcast('dashboard', 'group.removed', { group: groupName, queue: name, timestamp: Date.now() })
    }

    queue.events.on('queuePaused', onQueuePaused)
    queue.events.on('queueResumed', onQueueResumed)
    queue.events.on('batchAdded', onBatchAdded)
    queue.events.on('batchCompleted', onBatchCompleted)
    queue.events.on('batchFailed', onBatchFailed)
    queue.events.on('batchProgress', onBatchProgress)
    queue.events.on('groupCreated', onGroupCreated)
    queue.events.on('groupRemoved', onGroupRemoved)

    detachFns.push(
      () => queue.events.off('queuePaused', onQueuePaused),
      () => queue.events.off('queueResumed', onQueueResumed),
      () => queue.events.off('batchAdded', onBatchAdded),
      () => queue.events.off('batchCompleted', onBatchCompleted),
      () => queue.events.off('batchFailed', onBatchFailed),
      () => queue.events.off('batchProgress', onBatchProgress),
      () => queue.events.off('groupCreated', onGroupCreated),
      () => queue.events.off('groupRemoved', onGroupRemoved),
    )
  }

  return () => {
    for (const detach of detachFns.splice(0)) {
      detach()
    }
  }
}

// ---------------------------------------------------------------------------
// STX Page Resolution & Non-Blocking Server Rendering
// ---------------------------------------------------------------------------

interface DiscoveredPageRoute {
  filePath: string
  routeBase: string
  isDynamic: boolean
  regexes: RegExp[]
  paramNames: string[]
  specificity: number
}

function discoverPageRoutes(): DiscoveredPageRoute[] {
  const routes: DiscoveredPageRoute[] = []
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'layouts') continue
        walk(full)
        continue
      }
      if (!entry.name.endsWith('.stx')) continue

      const rel = relative(pagesDir, full).replace(/\\/g, '/')
      const routeBase = rel.replace(/\.stx$/, '')
      const paramNames = Array.from(routeBase.matchAll(/\[([^\]]+)\]/g)).map(m => m[1])
      const isDynamic = paramNames.length > 0

      let specificity = 0
      for (const seg of routeBase.split('/')) {
        if (seg.startsWith('[...')) specificity -= 10000
        else if (seg.startsWith('[')) specificity += 1
        else specificity += 100
      }

      const regexes: RegExp[] = []
      if (isDynamic) {
        const pattern = routeBase.replace(/\[([^\]]+)\]/g, '([^/]+)')
        regexes.push(new RegExp(`^/${pattern}$`))
      }
      else {
        const staticPath = routeBase === 'index'
          ? '/'
          : routeBase.endsWith('/index')
            ? `/${routeBase.slice(0, -'/index'.length)}`
            : `/${routeBase}`
        regexes.push(new RegExp(`^${staticPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`))
      }

      routes.push({ filePath: full, routeBase, isDynamic, regexes, paramNames, specificity })
    }
  }

  walk(pagesDir)
  routes.sort((a, b) => b.specificity - a.specificity)
  return routes
}

function matchPageRoute(
  pathname: string,
  routes: DiscoveredPageRoute[],
): { filePath: string, params: Record<string, string> } | null {
  const normalized = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname
  for (const route of routes) {
    for (const regex of route.regexes) {
      const match = normalized.match(regex)
      if (!match) continue
      const params: Record<string, string> = {}
      for (let i = 0; i < route.paramNames.length; i++) {
        const decoded = safeDecodeParam(match[i + 1] || '')
        params[route.paramNames[i]] = decoded ?? match[i + 1] ?? ''
      }
      return { filePath: route.filePath, params }
    }
  }
  return null
}

async function renderStxPage(
  filePath: string,
  params: Record<string, string>,
  req: Request,
): Promise<string> {
  const stx: any = await import('@stacksjs/stx')
  const { extractServerScriptsFromTemplate } = await import('bun-plugin-stx/serve')
  const rawTemplate = await Bun.file(filePath).text()
  const { serverScripts, templateContent } = extractServerScriptsFromTemplate(rawTemplate)

  const url = new URL(req.url)
  const context: Record<string, any> = {
    __filename: filePath,
    __dirname: dirname(filePath),
    __stx_runtime_head: {},
    __stx_head_preset: true,
    params,
    request: {
      url: req.url,
      path: url.pathname,
      search: url.search,
      method: req.method,
      params,
    },
  }

  for (const scriptBody of serverScripts) {
    await stx.extractVariables(scriptBody, context, filePath)
  }

  const options = {
    ...stx.defaultConfig,
    root: packageRoot,
    componentsDir,
    layoutsDir,
    partialsDir,
    storesDir,
    autoShell: true,
    buildMode: 'serve',
    ssr: true,
    app: stxConfig.app || {},
    router: stxConfig.router,
  }

  let output = await stx.processDirectives(templateContent, context, filePath, options, new Set<string>())
  output = await stx.injectRouterScript(output, {
    container: stxConfig.router?.container || 'main',
  })
  return output
}

function getClientIp(req: Request, server?: Server<any>): string {
  try {
    const addr = server?.requestIP?.(req)
    if (addr?.address) return addr.address
  }
  catch {
    // ignore
  }
  return '127.0.0.1'
}

// ---------------------------------------------------------------------------
// Main Non-Blocking Dashboard Server
// ---------------------------------------------------------------------------

/**
 * Serve the dashboard: its STX pages, JSON API, and live WebSocket hub on a
 * single non-blocking `Bun.serve` instance bound to `config.host` (default `127.0.0.1`).
 */
export async function serveDashboard(options: DashboardConfig = {}): Promise<DashboardServerHandle> {
  const config = resolveConfig(options)
  validateAuthConfig(config.auth)

  const authRateLimiter = new SlidingWindowRateLimiter(
    config.rateLimit?.windowMs ?? 60_000,
    config.rateLimit?.maxAuthFailures ?? 30,
  )
  const mutationRateLimiter = new SlidingWindowRateLimiter(
    config.rateLimit?.windowMs ?? 60_000,
    config.rateLimit?.maxMutations ?? 120,
  )
  const wsTokens = new WsTokenStore()

  const wsEnabled = options.broadcastPort !== false
  const wsHub = wsEnabled ? new DashboardWsHub() : null

  const attachedQueues = new WeakSet<object>()
  const detachFns: Array<() => void> = []

  const attachCurrentQueues = (): void => {
    if (!wsHub) return
    const freshQueues: any[] = []
    for (const q of getQueuesFromConfig(config)) {
      if (q && typeof q === 'object' && !attachedQueues.has(q)) {
        attachedQueues.add(q)
        freshQueues.push(q)
      }
    }
    if (freshQueues.length > 0) {
      detachFns.push(relayQueueEvents(wsHub, freshQueues))
    }
  }

  attachCurrentQueues()
  const queueWatcher = config.queueManager && wsHub
    ? setInterval(attachCurrentQueues, 5000)
    : null
  if (queueWatcher && typeof (queueWatcher as any).unref === 'function') {
    ;(queueWatcher as any).unref()
  }

  const { routes, onRequest } = dashboardRequestHandlers(config, {
    mintWsToken: () => (wsEnabled && config.auth?.enabled ? wsTokens.mint() : null),
  })
  const pageRoutes = discoverPageRoutes()

  const authorizeWsUpgrade = (req: Request, ip: string): Response | null => {
    const reqUrl = new URL(req.url)
    const origin = req.headers.get('origin')
    if (origin) {
      try {
        const originUrl = new URL(origin)
        // Allow same hostname (for both same-port and explicit broadcastPort)
        const sameOrigin = originUrl.origin === reqUrl.origin
        const sameHostForSplitPort = typeof options.broadcastPort === 'number'
          && originUrl.hostname === reqUrl.hostname
        if (!sameOrigin && !sameHostForSplitPort) {
          return new Response('Forbidden WebSocket origin', { status: 403 })
        }
      }
      catch {
        return new Response('Invalid WebSocket origin', { status: 403 })
      }
    }

    if (config.auth?.enabled) {
      const token = reqUrl.searchParams.get('token') || ''
      if (!wsTokens.verify(token)) {
        const authErr = checkRequestAuth(req, config.auth)
        if (authErr) return authErr
      }
    }

    if (wsHub && !wsHub.canAccept(ip)) {
      return new Response('Too many WebSocket connections', { status: 429 })
    }

    return null
  }

  const websocketHandler: Bun.WebSocketHandler<WsSocketData> = {
    maxPayloadLength: 64 * 1024,
    open(ws) {
      wsHub?.onOpen(ws)
    },
    message(ws, msg) {
      wsHub?.onMessage(ws, msg)
    },
    close(ws) {
      wsHub?.onClose(ws)
    },
  }

  const server = Bun.serve<WsSocketData>({
    hostname: config.host,
    port: config.port,
    websocket: websocketHandler,
    async fetch(req, srv): Promise<Response | undefined> {
      const url = new URL(req.url)
      const pathname = url.pathname
      const ip = getClientIp(req, srv)
      const isApi = pathname.startsWith('/api/')
      const isMutating = req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH' || req.method === 'DELETE'

      // 1. WebSocket upgrade at /ws (enforces origin + auth/token + per-IP limit)
      if (pathname === '/ws' && wsHub) {
        const wsErr = authorizeWsUpgrade(req, ip)
        if (wsErr) return withSecurityHeaders(wsErr, true)
        const upgraded = srv.upgrade(req, {
          data: { ip, channels: new Set<string>() },
        })
        if (upgraded) return undefined
        return withSecurityHeaders(new Response('WebSocket upgrade failed', { status: 400 }), true)
      }

      // 2. Outermost auth gate BEFORE every route (pages, /_stx/*, /api/*)
      if (config.auth?.enabled) {
        const authErr = checkRequestAuth(req, config.auth)
        if (authErr) {
          if (!authRateLimiter.check(ip)) {
            return withSecurityHeaders(
              Response.json({ error: 'Too many authentication attempts' }, { status: 429 }),
              isApi,
            )
          }
          return withSecurityHeaders(authErr, isApi)
        }
      }

      // 3. Mutation rate limiting
      if (isMutating && !mutationRateLimiter.check(ip)) {
        return withSecurityHeaders(
          Response.json({ error: 'Too many requests' }, { status: 429 }),
          isApi,
        )
      }

      // 4. Static JSON API routes
      if (routes[pathname]) {
        return routes[pathname](req)
      }

      // 5. Dynamic JSON API routes
      if (isApi) {
        const dynamicRes = await onRequest(req)
        if (dynamicRes) return dynamicRes
        return withSecurityHeaders(Response.json({ error: 'API route not found' }, { status: 404 }), true)
      }

      // 6. STX internal runtime/router/stores/crosswind assets (authenticated above!)
      if (pathname === '/_stx/runtime.js' || pathname === '/_stx/router.js') {
        const stx: any = await import('@stacksjs/stx')
        const content = pathname === '/_stx/runtime.js'
          ? await stx.getCachedSignalsRuntime(false)
          : await stx.getCachedRouterScript()
        return withSecurityHeaders(new Response(content, {
          headers: {
            'Content-Type': 'application/javascript; charset=utf-8',
            'Cache-Control': 'public, max-age=3600',
          },
        }), false)
      }

      if (pathname === '/_stx/stores.js') {
        const stx: any = await import('@stacksjs/stx')
        const code = typeof stx.getStoreScript === 'function' ? await stx.getStoreScript(storesDir) : null
        return withSecurityHeaders(new Response(code ?? '', {
          status: code === null ? 404 : 200,
          headers: {
            'Content-Type': 'application/javascript; charset=utf-8',
            'Cache-Control': 'no-store',
          },
        }), false)
      }

      const crosswindAsset = pathname.match(/^\/_stx\/crosswind\.([a-f0-9]{16})\.css$/)
      if (crosswindAsset) {
        const stx: any = await import('@stacksjs/stx')
        const css = typeof stx.getCrosswindServeAsset === 'function'
          ? stx.getCrosswindServeAsset(crosswindAsset[1])
          : undefined
        if (css === undefined) {
          return withSecurityHeaders(new Response('Not found', { status: 404 }), false)
        }
        return withSecurityHeaders(new Response(css, {
          headers: {
            'Content-Type': 'text/css; charset=utf-8',
            'Cache-Control': 'public, max-age=31536000, immutable',
          },
        }), false)
      }

      // 7. Browser TypeScript/JS modules referenced from STX templates (e.g. /functions/*, /stores/*)
      if (pathname.endsWith('.ts') || pathname.endsWith('.js')) {
        const candidate = resolve(packageRoot, pathname.slice(1))
        if (candidate.startsWith(`${packageRoot}/`) && existsSync(candidate) && statSync(candidate).isFile()) {
          const { bundleBrowserAsset } = await import('bun-plugin-stx/serve')
          return withSecurityHeaders(await bundleBrowserAsset(candidate), false)
        }
      }

      // 8. STX page routes
      const matchedPage = matchPageRoute(pathname, pageRoutes)
      if (matchedPage) {
        try {
          const html = await renderStxPage(matchedPage.filePath, matchedPage.params, req)
          return withSecurityHeaders(new Response(html, {
            headers: {
              'Content-Type': 'text/html; charset=utf-8',
              'Cache-Control': 'no-store',
            },
          }), false)
        }
        catch {
          return withSecurityHeaders(
            new Response('<h1>Internal Server Error</h1>', {
              status: 500,
              headers: { 'Content-Type': 'text/html; charset=utf-8' },
            }),
            false,
          )
        }
      }

      return withSecurityHeaders(
        new Response('<h1>Not Found</h1>', {
          status: 404,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        }),
        false,
      )
    },
  })

  // Optional separate WebSocket port if the caller explicitly requested broadcastPort !== port
  let separateWsServer: Server<WsSocketData> | null = null
  const actualPort = server.port ?? config.port
  if (wsHub && typeof options.broadcastPort === 'number' && options.broadcastPort !== actualPort) {
    separateWsServer = Bun.serve<WsSocketData>({
      hostname: config.host,
      port: options.broadcastPort,
      websocket: websocketHandler,
      fetch(req, srv): Response | undefined {
        const url = new URL(req.url)
        if (url.pathname !== '/ws') {
          return withSecurityHeaders(new Response('Not found', { status: 404 }), true)
        }
        const ip = getClientIp(req, srv)
        const wsErr = authorizeWsUpgrade(req, ip)
        if (wsErr) return withSecurityHeaders(wsErr, true)
        const upgraded = srv.upgrade(req, {
          data: { ip, channels: new Set<string>() },
        })
        if (upgraded) return undefined
        return withSecurityHeaders(new Response('WebSocket upgrade failed', { status: 400 }), true)
      },
    })
  }

  const wsUrl = wsEnabled
    ? resolveWsUrl(undefined, {
        ...config,
        port: actualPort,
        broadcastPort: separateWsServer ? (separateWsServer.port ?? options.broadcastPort) : undefined,
      })
    : null

  return {
    server,
    port: actualPort,
    host: config.host,
    wsUrl,
    broadcast: wsHub,
    close: async (): Promise<void> => {
      if (queueWatcher) clearInterval(queueWatcher)
      for (const detach of detachFns.splice(0)) {
        detach()
      }
      wsHub?.closeAll()
      if (separateWsServer) {
        separateWsServer.stop(true)
        separateWsServer = null
      }
      server.stop(true)
    },
  }
}
