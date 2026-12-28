import type { Server, ServerWebSocket } from 'bun'
import type { QueueSource } from './source'
import type { AuthConfig, DashboardConfig } from './types'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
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
  fetchDlqJobsWithTotal,
  fetchHealthCheck,
  fetchJobById,
  fetchJobGroupById,
  fetchJobGroupJobs,
  fetchJobLogs,
  fetchQueueById,
  getQueueId,
  getQueuesFromConfig,
  InvalidRequestError,
  obliterateQueueById,
  pauseCronSchedule,
  parsePaginationParams,
  pauseQueueById,
  removeDlqJob,
  republishAllDlqJobs,
  republishDlqJob,
  resolveConfig,
  resolveWsUrl,
  resumeCronSchedule,
  resumeQueueById,
  retryAllFailedJobs,
  retryJobById,
  triggerCronSchedule,
  updateJobData,
} from './api'
import { openDemoSource } from './demo'
import { createPageLoader } from './pages'
import { getClientUrl, getForwardedIp, isAllowedHost, isLoopbackHost, normalizeIp } from './request-origin'
import { openRedisSource } from './source'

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
  [Symbol.asyncDispose]: () => Promise<void>
}

export interface WsSocketData {
  ip: string
  channels: Set<string>
  authenticated: boolean
  authTimer?: ReturnType<typeof setTimeout>
  msgTimestamps: number[]
}

const DEFAULT_MAX_REQUEST_BODY_SIZE = 1024 * 1024 // 1 MiB
const MAX_WS_CHANNELS_PER_SOCKET = 50
const MAX_WS_CHANNEL_LENGTH = 128
const MAX_WS_CONNECTIONS_PER_IP = 20
const MAX_WS_MESSAGES_PER_WINDOW = 60
const WS_MESSAGE_WINDOW_MS = 10_000
const WS_FIRST_FRAME_AUTH_TIMEOUT_MS = 5_000
const WS_TOKEN_TTL_MS = 30_000
const MAX_WS_TOKENS = 1000
const MAX_WS_TOKENS_PER_IP = 20
const VALID_CHANNEL_RE = /^[a-zA-Z0-9._:-]{1,128}$/
const WS_TOKEN_SUBPROTOCOL_PREFIX = 'bun-queue-token.'
const WS_AUTH_SUBPROTOCOL = 'bun-queue-auth'

const CSP_HEADER = [
  'default-src \'self\'',
  'script-src \'self\' \'unsafe-inline\' \'unsafe-eval\'',
  'style-src \'self\' \'unsafe-inline\'',
  'img-src \'self\' data:',
  'connect-src \'self\' ws: wss:',
  'object-src \'none\'',
  'base-uri \'self\'',
  'form-action \'self\'',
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

function isTrustedProxyPeer(peerIp: string, trustProxy?: boolean | string[]): boolean {
  if (!trustProxy) return false
  if (trustProxy === true) return true
  const normalizedPeer = normalizeIp(peerIp)
  return trustProxy.some(allowed => normalizeIp(allowed) === normalizedPeer)
}

/**
 * Guard mutating HTTP requests against cross-origin CSRF.
 */
export function checkSameOrigin(req: Request, opts: { trustedProxy?: boolean } = {}): Response | null {
  const expectedOrigin = getClientUrl(req, opts.trustedProxy ?? false).origin
  const secFetchSite = req.headers.get('sec-fetch-site')
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    return Response.json({ error: 'Cross-site mutation rejected' }, { status: 403 })
  }

  const origin = req.headers.get('origin')
  if (origin) {
    try {
      const originUrl = new URL(origin)
      if (originUrl.origin !== expectedOrigin) {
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
      if (refererUrl.origin !== expectedOrigin) {
        return Response.json({ error: 'Cross-origin referer rejected' }, { status: 403 })
      }
      return null
    }
    catch {
      return Response.json({ error: 'Invalid Referer header' }, { status: 403 })
    }
  }

  // Allow explicit non-browser API clients sending X-Requested-With,
  // or browsers with explicit same-origin/none Sec-Fetch-Site.
  // Do NOT allow bare Authorization alone because browsers attach cached Basic Auth on cross-site requests.
  if (secFetchSite === 'same-origin' || secFetchSite === 'none') return null
  if (req.headers.get('x-requested-with')) return null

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
  private readonly maxBuckets = 2000
  private lastPruneAt = 0

  constructor(windowMs: number, maxHits: number) {
    this.windowMs = windowMs
    this.maxHits = maxHits
  }

  isBlocked(key: string): { blocked: boolean, retryAfterSeconds: number } {
    const now = Date.now()
    const cutoff = now - this.windowMs
    const existing = this.buckets.get(key)
    if (!existing || existing.length === 0) {
      return { blocked: false, retryAfterSeconds: 0 }
    }
    const active = existing.filter(ts => ts > cutoff)
    if (active.length === 0) {
      this.buckets.delete(key)
      return { blocked: false, retryAfterSeconds: 0 }
    }
    if (active.length !== existing.length) {
      this.buckets.set(key, active)
    }
    if (active.length >= this.maxHits) {
      const oldest = active[0]
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000))
      return { blocked: true, retryAfterSeconds }
    }
    return { blocked: false, retryAfterSeconds: 0 }
  }

  record(key: string): { allowed: boolean, retryAfterSeconds: number } {
    const now = Date.now()
    const cutoff = now - this.windowMs
    const list = (this.buckets.get(key) || []).filter(ts => ts > cutoff)
    if (list.length >= this.maxHits) {
      this.buckets.set(key, list)
      const oldest = list[0]
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000))
      return { allowed: false, retryAfterSeconds }
    }
    list.push(now)
    this.buckets.delete(key)
    this.buckets.set(key, list)
    this.maybePrune(now, cutoff)
    return { allowed: true, retryAfterSeconds: 0 }
  }

  check(key: string): boolean {
    return this.record(key).allowed
  }

  private maybePrune(now: number, cutoff: number): void {
    const intervalElapsed = now - this.lastPruneAt >= Math.max(1000, Math.floor(this.windowMs / 2))
    if (!intervalElapsed && this.buckets.size <= this.maxBuckets) return
    this.lastPruneAt = now

    for (const [k, timestamps] of this.buckets) {
      const active = timestamps.filter(ts => ts > cutoff)
      if (active.length === 0) this.buckets.delete(k)
      else this.buckets.set(k, active)
    }

    // Hard cap via insertion order (oldest touched keys first)
    while (this.buckets.size > this.maxBuckets) {
      const oldestKey = this.buckets.keys().next().value
      if (!oldestKey) break
      this.buckets.delete(oldestKey)
    }
  }
}

interface WsTokenEntry {
  expiresAt: number
  ip: string
}

class WsTokenStore {
  private readonly tokens = new Map<string, WsTokenEntry>()
  private readonly tokensByIp = new Map<string, Set<string>>()

  mint(ip: string): string {
    this.prune()
    const normIp = normalizeIp(ip)

    let ipSet = this.tokensByIp.get(normIp)
    if (!ipSet) {
      ipSet = new Set<string>()
      this.tokensByIp.set(normIp, ipSet)
    }

    // Per-IP quota prevents one client from evicting other IPs' tokens
    while (ipSet.size >= MAX_WS_TOKENS_PER_IP) {
      const oldestForIp = ipSet.values().next().value
      if (!oldestForIp) break
      this.deleteToken(oldestForIp)
    }

    if (this.tokens.size >= MAX_WS_TOKENS) {
      const oldestGlobal = this.tokens.keys().next().value
      if (oldestGlobal) this.deleteToken(oldestGlobal)
    }

    const token = randomBytes(32).toString('hex')
    this.tokens.set(token, { expiresAt: Date.now() + WS_TOKEN_TTL_MS, ip: normIp })
    ipSet.add(token)
    return token
  }

  /**
   * Single-use, IP-bound token verification (consumed on first valid use).
   */
  consume(candidate: string, ip: string): boolean {
    if (!candidate) return false
    this.prune()
    const entry = this.tokens.get(candidate)
    if (!entry) return false
    if (entry.expiresAt < Date.now()) {
      this.deleteToken(candidate)
      return false
    }
    if (entry.ip !== normalizeIp(ip)) {
      return false
    }
    this.deleteToken(candidate)
    return true
  }

  private deleteToken(token: string): void {
    const entry = this.tokens.get(token)
    if (!entry) return
    this.tokens.delete(token)
    const ipSet = this.tokensByIp.get(entry.ip)
    if (ipSet) {
      ipSet.delete(token)
      if (ipSet.size === 0) this.tokensByIp.delete(entry.ip)
    }
  }

  private prune(): void {
    const now = Date.now()
    for (const [token, entry] of this.tokens) {
      if (entry.expiresAt < now) this.deleteToken(token)
    }
  }
}

// ---------------------------------------------------------------------------
// Single-Port WebSocket Hub (compatible with STX useWebSocket AND event protocol)
// ---------------------------------------------------------------------------

export class DashboardWsHub implements BroadcastTarget {
  private readonly sockets = new Set<ServerWebSocket<WsSocketData>>()
  private readonly connectionsByIp = new Map<string, number>()
  private readonly verifyAuthToken?: (token: string, ip: string) => boolean

  constructor(opts: { verifyAuthToken?: (token: string, ip: string) => boolean } = {}) {
    this.verifyAuthToken = opts.verifyAuthToken
  }

  canAccept(ip: string): boolean {
    return (this.connectionsByIp.get(ip) || 0) < MAX_WS_CONNECTIONS_PER_IP
  }

  onOpen(ws: ServerWebSocket<WsSocketData>): void {
    this.sockets.add(ws)
    const ip = ws.data.ip
    this.connectionsByIp.set(ip, (this.connectionsByIp.get(ip) || 0) + 1)
    if (!ws.data.authenticated) {
      ws.data.authTimer = setTimeout(() => {
        if (!ws.data.authenticated) {
          try {
            ws.close(1008, 'Authentication timeout')
          }
          catch {
            // ignore
          }
        }
      }, WS_FIRST_FRAME_AUTH_TIMEOUT_MS)
      if (typeof (ws.data.authTimer as any)?.unref === 'function') {
        ;(ws.data.authTimer as any).unref()
      }
      try {
        ws.send(JSON.stringify({ type: 'auth_required', event: 'auth_required', timestamp: Date.now() }))
      }
      catch {
        // ignore
      }
      return
    }
    try {
      ws.send(JSON.stringify({ type: 'connected', event: 'connected', timestamp: Date.now() }))
    }
    catch {
      // ignore send errors on immediately closed sockets
    }
  }

  onClose(ws: ServerWebSocket<WsSocketData>): void {
    if (ws.data.authTimer) {
      clearTimeout(ws.data.authTimer)
      ws.data.authTimer = undefined
    }
    if (!this.sockets.delete(ws)) return
    const ip = ws.data.ip
    const current = this.connectionsByIp.get(ip) || 0
    if (current <= 1) this.connectionsByIp.delete(ip)
    else this.connectionsByIp.set(ip, current - 1)
  }

  onMessage(ws: ServerWebSocket<WsSocketData>, raw: string | Buffer): void {
    // Per-socket inbound message rate limiting
    const now = Date.now()
    const cutoff = now - WS_MESSAGE_WINDOW_MS
    const recent = ws.data.msgTimestamps.filter(ts => ts > cutoff)
    if (recent.length >= MAX_WS_MESSAGES_PER_WINDOW) {
      try {
        ws.close(1008, 'Message rate limit exceeded')
      }
      catch {
        // ignore
      }
      return
    }
    recent.push(now)
    ws.data.msgTimestamps = recent

    try {
      const text = typeof raw === 'string' ? raw : raw.toString('utf8')
      const msg = JSON.parse(text) as Record<string, any>
      const action = typeof msg.type === 'string'
        ? msg.type
        : typeof msg.event === 'string'
          ? msg.event
          : ''

      if (!ws.data.authenticated) {
        if (action === 'auth' && typeof msg.token === 'string' && this.verifyAuthToken?.(msg.token, ws.data.ip)) {
          ws.data.authenticated = true
          if (ws.data.authTimer) {
            clearTimeout(ws.data.authTimer)
            ws.data.authTimer = undefined
          }
          ws.send(JSON.stringify({ type: 'connected', event: 'connected', timestamp: Date.now() }))
          return
        }
        try {
          ws.close(1008, 'Authentication required')
        }
        catch {
          // ignore
        }
        return
      }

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
      if (!ws.data.authenticated || !ws.data.channels.has(channel)) continue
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
      if (ws.data.authTimer) {
        clearTimeout(ws.data.authTimer)
        ws.data.authTimer = undefined
      }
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

async function parseJsonBody(
  req: Request,
  maxBytes: number = DEFAULT_MAX_REQUEST_BODY_SIZE,
): Promise<Record<string, any>> {
  const contentLengthHeader = req.headers.get('content-length')
  if (contentLengthHeader) {
    const declared = Number.parseInt(contentLengthHeader, 10)
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new InvalidRequestError('Request body too large', 413)
    }
  }

  let text = ''
  if (req.body) {
    const reader = req.body.getReader()
    const chunks: Uint8Array[] = []
    let totalBytes = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value) {
          totalBytes += value.byteLength
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => {})
            throw new InvalidRequestError('Request body too large', 413)
          }
          chunks.push(value)
        }
      }
    }
    finally {
      reader.releaseLock()
    }
    const merged = new Uint8Array(totalBytes)
    let offset = 0
    for (const chunk of chunks) {
      merged.set(chunk, offset)
      offset += chunk.byteLength
    }
    text = new TextDecoder().decode(merged)
  }
  else {
    text = await req.text()
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new InvalidRequestError('Request body too large', 413)
    }
  }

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

/**
 * Build the dashboard's JSON API handlers with authentication, origin validation,
 * proper URL decoding, security headers, and full operational CRUD endpoints.
 */
export function dashboardRequestHandlers(
  config: DashboardConfig,
  internalOpts: {
    mintWsToken?: (req: Request) => string | null
    skipAuth?: boolean
    isTrustedProxy?: (req: Request) => boolean
    maxRequestBodySize?: number
  } = {},
): {
  routes: Record<string, RequestHandler>
  onRequest: (req: Request) => Response | Promise<Response> | null
} {
  const resolved = resolveConfig(config)
  validateAuthConfig(resolved.auth)
  const maxBodyBytes = internalOpts.maxRequestBodySize ?? resolved.maxRequestBodySize ?? DEFAULT_MAX_REQUEST_BODY_SIZE
  const checkTrustedProxy = (req: Request): boolean =>
    internalOpts.isTrustedProxy ? internalOpts.isTrustedProxy(req) : resolved.trustProxy === true
  const api = createApiRoutes(resolved, {
    mintWsToken: internalOpts.mintWsToken,
    isTrustedProxy: checkTrustedProxy,
  })

  const routes: Record<string, RequestHandler> = Object.fromEntries(
    Object.entries(api).map(([path, handler]) => [
      path,
      async (req: Request): Promise<Response> => {
        if (!internalOpts.skipAuth) {
          const authErr = checkRequestAuth(req, resolved.auth)
          if (authErr) return withSecurityHeaders(authErr, true)
        }
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          return withSecurityHeaders(Response.json({ error: 'Method not allowed' }, { status: 405 }), true)
        }
        return withSecurityHeaders(await handler(req), true)
      },
    ]),
  )

  const handleDynamicApi = async (req: Request, url: URL): Promise<Response | null> => {
    const { pathname } = url
    const trustedProxy = checkTrustedProxy(req)
    const checkCsrf = (): Response | null => checkSameOrigin(req, { trustedProxy })
    const readBody = (): Promise<Record<string, any>> => parseJsonBody(req, maxBodyBytes)
    const notFound = (what: string): Response => Response.json({ error: `${what} not found` }, { status: 404 })
    const badRequest = (msg: string): Response => Response.json({ error: msg }, { status: 400 })
    const methodNotAllowed = (): Response => Response.json({ error: 'Method not allowed' }, { status: 405 })

    if (resolved.readOnly && req.method !== 'GET' && req.method !== 'HEAD') {
      return Response.json({ error: 'This dashboard is read-only' }, { status: 403 })
    }

    // POST /api/jobs/retry-all | /api/dlq/republish-all, with { queue } for one queue only
    if (pathname === '/api/jobs/retry-all' || pathname === '/api/dlq/republish-all') {
      if (req.method !== 'POST') return methodNotAllowed()
      const csrfErr = checkCsrf()
      if (csrfErr) return csrfErr
      const { queue } = await readBody()
      if (queue !== undefined && (typeof queue !== 'string' || !queue)) return badRequest('"queue" must be the name of a queue')
      const result = await (pathname === '/api/jobs/retry-all' ? retryAllFailedJobs : republishAllDlqJobs)(resolved, queue)
      return result ? Response.json(result) : notFound('Queue')
    }

    // POST /api/jobs/bulk-retry
    if (pathname === '/api/jobs/bulk-retry') {
      if (req.method !== 'POST') return methodNotAllowed()
      const csrfErr = checkCsrf()
      if (csrfErr) return csrfErr
      const body = await readBody()
      const items = Array.isArray(body.jobs)
        ? body.jobs
        : Array.isArray(body.ids)
          ? body.ids.map((id: string) => ({ id, queue: body.queue }))
          : null
      if (!items || items.length === 0) return badRequest('Provide a non-empty "ids" or "jobs" array')
      if (!items.every((item: any) => item && typeof item === 'object' && typeof item.id === 'string' && item.id.length > 0)) {
        return badRequest('Each job entry must be an object with a non-empty string "id"')
      }
      return Response.json(await bulkRetryJobs(resolved, items))
    }

    // POST /api/jobs/bulk-delete
    if (pathname === '/api/jobs/bulk-delete') {
      if (req.method !== 'POST') return methodNotAllowed()
      const csrfErr = checkCsrf()
      if (csrfErr) return csrfErr
      const body = await readBody()
      const items = Array.isArray(body.jobs)
        ? body.jobs
        : Array.isArray(body.ids)
          ? body.ids.map((id: string) => ({ id, queue: body.queue }))
          : null
      if (!items || items.length === 0) return badRequest('Provide a non-empty "ids" or "jobs" array')
      if (!items.every((item: any) => item && typeof item === 'object' && typeof item.id === 'string' && item.id.length > 0)) {
        return badRequest('Each job entry must be an object with a non-empty string "id"')
      }
      return Response.json(await bulkDeleteJobs(resolved, items))
    }

    // POST /api/jobs/:id/retry
    const jobRetry = pathname.match(/^\/api\/jobs\/([^/]+)\/retry$/)
    if (jobRetry) {
      if (req.method !== 'POST') return methodNotAllowed()
      const csrfErr = checkCsrf()
      if (csrfErr) return csrfErr
      const id = safeDecodeParam(jobRetry[1])
      if (!id) return badRequest('Invalid job ID encoding')
      const queueName = url.searchParams.get('queue') ?? undefined
      const ok = await retryJobById(resolved, id, queueName)
      return ok ? Response.json({ retried: true, id }) : notFound('Job')
    }

    // GET /api/jobs/:id/logs
    const jobLogsMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/logs$/)
    if (jobLogsMatch) {
      if (req.method !== 'GET') return methodNotAllowed()
      const id = safeDecodeParam(jobLogsMatch[1])
      if (!id) return badRequest('Invalid job ID encoding')
      const queueName = url.searchParams.get('queue') ?? undefined
      const res = await fetchJobLogs(resolved, id, queueName)
      return res ? Response.json(res) : notFound('Job')
    }

    // PATCH /api/jobs/:id/data
    const jobDataMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/data$/)
    if (jobDataMatch) {
      if (req.method !== 'PATCH') return methodNotAllowed()
      const csrfErr = checkCsrf()
      if (csrfErr) return csrfErr
      const id = safeDecodeParam(jobDataMatch[1])
      if (!id) return badRequest('Invalid job ID encoding')
      const body = await readBody()
      if (!('data' in body)) return badRequest('Request body must contain a "data" field')
      const queueName = url.searchParams.get('queue') ?? (typeof body.queue === 'string' ? body.queue : undefined)
      const updated = await updateJobData(resolved, id, body.data, queueName)
      return updated ? Response.json(updated) : notFound('Job')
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
        const csrfErr = checkCsrf()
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
      const csrfErr = checkCsrf()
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
      const csrfErr = checkCsrf()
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
        const { limit, offset } = parsePaginationParams(url)
        const { jobs, total } = await fetchDlqJobsWithTotal(resolved, queueId, limit, offset)
        return Response.json(jobs, { headers: { 'X-Total-Count': String(total) } })
      }
      if (req.method === 'DELETE') {
        const csrfErr = checkCsrf()
        if (csrfErr) return csrfErr
        const ok = await clearDlq(resolved, queueId)
        return ok ? Response.json({ cleared: true, queue: queueId }) : notFound('Queue')
      }
      return methodNotAllowed()
    }

    // POST /api/queues/:id/pause | resume | empty | obliterate | clean | jobs
    const queueAction = pathname.match(/^\/api\/queues\/([^/]+)\/(pause|resume|empty|obliterate|clean|jobs)$/)
    if (queueAction) {
      if (req.method !== 'POST') return methodNotAllowed()
      const csrfErr = checkCsrf()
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
      if (action === 'obliterate') {
        const { confirm } = await readBody()
        if (confirm !== queueId) return badRequest('Set "confirm" to the name of the queue to delete it')
        const ok = await obliterateQueueById(resolved, queueId)
        return ok ? Response.json({ obliterated: true, queue: queueId }) : notFound('Queue')
      }
      if (action === 'clean') {
        const body = await readBody()
        const graceMs = typeof body.graceMs === 'number' ? body.graceMs : 0
        const status = ['completed', 'failed', 'delayed', 'waiting'].includes(body.status)
          ? body.status
          : 'completed'
        const res = await cleanQueueById(resolved, queueId, graceMs, status)
        return res ? Response.json({ queue: queueId, ...res }) : notFound('Queue')
      }
      if (action === 'jobs') {
        const body = await readBody()
        const created = await addJobToQueue(resolved, queueId, {
          data: body.data,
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

    // POST /api/schedules/:queue/:id/(pause|resume|trigger)
    const scheduleAction = pathname.match(/^\/api\/schedules\/([^/]+)\/([^/]+)\/(pause|resume|trigger)$/)
    if (scheduleAction) {
      if (req.method !== 'POST') return methodNotAllowed()
      const csrfErr = checkCsrf()
      if (csrfErr) return csrfErr
      const queueId = safeDecodeParam(scheduleAction[1])
      const scheduleId = safeDecodeParam(scheduleAction[2])
      if (!queueId || !scheduleId) return badRequest('Invalid schedule parameters')
      if (scheduleAction[3] === 'trigger') {
        const res = await triggerCronSchedule(resolved, queueId, scheduleId)
        return res ? Response.json(res, { status: 201 }) : notFound('Schedule')
      }
      const ok = scheduleAction[3] === 'pause'
        ? await pauseCronSchedule(resolved, queueId, scheduleId)
        : await resumeCronSchedule(resolved, queueId, scheduleId)
      return ok ? Response.json({ ok: true, queue: queueId, id: scheduleId }) : notFound('Schedule')
    }

    // DELETE /api/schedules/:queue/:id
    const scheduleDelete = pathname.match(/^\/api\/schedules\/([^/]+)\/([^/]+)$/)
    if (scheduleDelete) {
      if (req.method !== 'DELETE') return methodNotAllowed()
      const csrfErr = checkCsrf()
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
      const pageOpts = { ...parsePaginationParams(url), includeData: url.searchParams.get('includeData') !== 'false' }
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
      const pageOpts = { ...parsePaginationParams(url), includeData: url.searchParams.get('includeData') !== 'false' }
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

    // Enforce auth on ALL routes when enabled (skip when already authenticated by outer gate)
    if (!internalOpts.skipAuth) {
      const authErr = checkRequestAuth(req, resolved.auth)
      if (authErr) return withSecurityHeaders(authErr, url.pathname.startsWith('/api/'))
    }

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

const QUEUE_EVENTS: Array<[event: string, name: string]> = [
  ['jobAdded', 'job.added'],
  ['jobCompleted', 'job.completed'],
  ['jobFailed', 'job.failed'],
  ['jobActive', 'job.active'],
  ['jobProgress', 'job.progress'],
  ['jobStalled', 'job.stalled'],
  ['jobRemoved', 'job.removed'],
  ['jobDelayed', 'job.delayed'],
  ['jobRetried', 'job.retried'],
  ['jobMovedToDeadLetter', 'job.dead_letter'],
  ['jobRepublishedFromDeadLetter', 'job.republished'],
]

/**
 * Relay each queue's job/batch/group/pause events to the dashboard WebSocket channels.
 * Returns a cleanup function that detaches every registered event listener.
 */
export function relayQueueEvents(broadcast: BroadcastTarget, queues: any[]): () => void {
  const detachFns: Array<() => void> = []

  for (const queue of queues) {
    if (!queue?.events) continue
    const name = getQueueId(queue)

    for (const [event, message] of QUEUE_EVENTS) {
      const listener = (jobId: string, detail?: unknown, reason?: string): void => {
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
        if (event === 'jobMovedToDeadLetter') data.reason = reason
        broadcast.broadcast(`queue.${name}`, message, data)
        broadcast.broadcast('dashboard', message, data)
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
    const relayQueueChange = (message: string) => (): void => {
      const payload = { queue: name, timestamp: Date.now() }
      broadcast.broadcast(`queue.${name}`, message, payload)
      broadcast.broadcast('dashboard', message, payload)
    }
    const onQueueDrained = relayQueueChange('queue.drained')
    const onQueueObliterated = relayQueueChange('queue.obliterated')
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
    queue.events.on('queueDrained', onQueueDrained)
    queue.events.on('queueObliterated', onQueueObliterated)
    queue.events.on('batchAdded', onBatchAdded)
    queue.events.on('batchCompleted', onBatchCompleted)
    queue.events.on('batchFailed', onBatchFailed)
    queue.events.on('batchProgress', onBatchProgress)
    queue.events.on('groupCreated', onGroupCreated)
    queue.events.on('groupRemoved', onGroupRemoved)

    detachFns.push(
      () => queue.events.off('queuePaused', onQueuePaused),
      () => queue.events.off('queueResumed', onQueueResumed),
      () => queue.events.off('queueDrained', onQueueDrained),
      () => queue.events.off('queueObliterated', onQueueObliterated),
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
// Request Helpers
// ---------------------------------------------------------------------------

function getPeerIp(req: Request, server?: Server<any>): string {
  try {
    const addr = server?.requestIP?.(req)
    if (addr?.address) return addr.address
  }
  catch {
    // ignore
  }
  return '127.0.0.1'
}

function getClientIp(req: Request, server?: Server<any>, trustProxy?: boolean | string[]): { ip: string, trustedProxy: boolean } {
  const peerIp = getPeerIp(req, server)
  if (!trustProxy || !isTrustedProxyPeer(peerIp, trustProxy)) return { ip: normalizeIp(peerIp), trustedProxy: false }
  return { ip: getForwardedIp(req.headers.get('x-forwarded-for'), trustProxy) ?? normalizeIp(peerIp), trustedProxy: true }
}

/** Refuse a host name that was not configured, see `DashboardConfig.allowedHosts`. */
function checkHost(req: Request, config: DashboardConfig, trustedProxy: boolean): Response | null {
  // A browser does not send the login of the dashboard to a page of another domain
  if (config.auth?.enabled && !config.allowedHosts) return null
  const hosts = [new URL(req.url).hostname, getClientUrl(req, trustedProxy).hostname]
  const allowed = [...config.allowedHosts ?? [], ...config.host ? [config.host] : []]
  const refused = hosts.find(host => !isAllowedHost(host, allowed))
  return refused === undefined
    ? null
    : Response.json({ error: `Host ${refused} is not allowed. Add it to allowedHosts, or enable auth.` }, { status: 403 })
}

function rateLimitResponse(message: string, retryAfterSeconds: number): Response {
  return Response.json(
    { error: message },
    {
      status: 429,
      headers: { 'Retry-After': String(Math.max(1, retryAfterSeconds)) },
    },
  )
}

function parseWsSubprotocols(req: Request): string[] {
  const raw = req.headers.get('sec-websocket-protocol') || ''
  return raw
    .split(',')
    .map(p => p.trim())
    .filter(Boolean)
}

// ---------------------------------------------------------------------------
// Main Non-Blocking Dashboard Server
// ---------------------------------------------------------------------------

function openSource(config: DashboardConfig): Promise<QueueSource> | null {
  if (config.queues || config.queueManager) return null
  if (config.redis) return openRedisSource(config.redis)
  if (config.demo) return openDemoSource()
  throw new Error('The dashboard has nothing to show: pass queues, queueManager, redis or demo')
}

/**
 * Serve the dashboard: its STX pages, JSON API, and live WebSocket hub on a
 * single non-blocking `Bun.serve` instance bound to `config.host` (default `127.0.0.1`).
 */
export async function serveDashboard(options: DashboardConfig = {}): Promise<DashboardServerHandle> {
  const config = resolveConfig(options)
  validateAuthConfig(config.auth)

  const source = await openSource(config)
  if (source) config.queues = source.queues

  if (!isLoopbackHost(config.host) && !config.auth?.enabled) {
    console.warn(
      `[bun-queue/devtools] WARNING: Dashboard is listening on ${config.host}:${config.port} with authentication disabled. Enable auth or bind to 127.0.0.1 in production.`,
    )
  }

  const maxRequestBodySize = config.maxRequestBodySize ?? DEFAULT_MAX_REQUEST_BODY_SIZE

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
  const wsHub = wsEnabled
    ? new DashboardWsHub({
        verifyAuthToken: (token, ip) => wsTokens.consume(token, ip),
      })
    : null

  const attachedQueues = new WeakSet<object>()
  const detachFns: Array<() => void> = []

  const attachCurrentQueues = (): void => {
    if (!wsHub) return
    const freshQueues: any[] = []
    for (const q of source?.feeds ?? getQueuesFromConfig(config)) {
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
  const queueWatcher = (config.queueManager || source) && wsHub
    ? setInterval(attachCurrentQueues, 5000)
    : null
  if (queueWatcher && typeof (queueWatcher as any).unref === 'function') {
    ;(queueWatcher as any).unref()
  }

  const reqContextMap = new WeakMap<Request, { ip: string, trustedProxy: boolean }>()

  const { routes, onRequest } = dashboardRequestHandlers(config, {
    skipAuth: true,
    maxRequestBodySize,
    isTrustedProxy: req => reqContextMap.get(req)?.trustedProxy ?? (config.trustProxy === true),
    mintWsToken: (req) => {
      if (!wsEnabled || !config.auth?.enabled) return null
      const ip = reqContextMap.get(req)?.ip ?? '127.0.0.1'
      return wsTokens.mint(ip)
    },
  })
  const loadPage = createPageLoader()

  const authorizeWsUpgrade = (
    req: Request,
    ip: string,
    trustedProxy: boolean,
  ): { error?: Response, authenticated: boolean, subprotocol?: string } => {
    // 1. Check auth rate limiter BEFORE hashing/token work
    if (config.auth?.enabled) {
      const blocked = authRateLimiter.isBlocked(ip)
      if (blocked.blocked) {
        return {
          error: rateLimitResponse('Too many authentication attempts', blocked.retryAfterSeconds),
          authenticated: false,
        }
      }
    }

    const reqUrl = new URL(req.url)
    const expectedOrigin = getClientUrl(req, trustedProxy).origin
    const origin = req.headers.get('origin')
    if (origin) {
      try {
        const originUrl = new URL(origin)
        const expectedUrl = new URL(expectedOrigin)
        // Allow same origin (for both same-port and explicit broadcastPort)
        const sameOrigin = originUrl.origin === expectedUrl.origin
        const sameHostForSplitPort = typeof options.broadcastPort === 'number'
          && originUrl.hostname === expectedUrl.hostname
        if (!sameOrigin && !sameHostForSplitPort) {
          return { error: new Response('Forbidden WebSocket origin', { status: 403 }), authenticated: false }
        }
      }
      catch {
        return { error: new Response('Invalid WebSocket origin', { status: 403 }), authenticated: false }
      }
    }

    let authenticated = !config.auth?.enabled
    let subprotocol: string | undefined

    if (config.auth?.enabled) {
      const subprotocols = parseWsSubprotocols(req)
      const tokenProto = subprotocols.find(p => p.startsWith(WS_TOKEN_SUBPROTOCOL_PREFIX))
      if (tokenProto) {
        const token = tokenProto.slice(WS_TOKEN_SUBPROTOCOL_PREFIX.length)
        if (wsTokens.consume(token, ip)) {
          authenticated = true
          subprotocol = tokenProto
        }
      }
      else if (subprotocols.includes(WS_AUTH_SUBPROTOCOL)) {
        // First-frame auth mode: upgrade now, require `{ type: 'auth', token }` within 5s
        authenticated = false
        subprotocol = WS_AUTH_SUBPROTOCOL
      }

      if (!authenticated && subprotocol !== WS_AUTH_SUBPROTOCOL) {
        const queryToken = reqUrl.searchParams.get('token') || ''
        if (queryToken && wsTokens.consume(queryToken, ip)) {
          authenticated = true
        }
        else {
          const authErr = checkRequestAuth(req, config.auth)
          if (authErr) {
            const rec = authRateLimiter.record(ip)
            if (!rec.allowed) {
              return {
                error: rateLimitResponse('Too many authentication attempts', rec.retryAfterSeconds),
                authenticated: false,
              }
            }
            return { error: authErr, authenticated: false }
          }
          authenticated = true
        }
      }
    }

    if (wsHub && !wsHub.canAccept(ip)) {
      return { error: new Response('Too many WebSocket connections', { status: 429 }), authenticated: false }
    }

    return { authenticated, subprotocol }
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

  const assetCacheScope = config.auth?.enabled ? 'private' : 'public'

  const server = Bun.serve<WsSocketData>({
    // Rendering a page for the first time can take longer than the default of 10 seconds on a busy machine
    idleTimeout: 120,
    hostname: config.host,
    port: config.port,
    maxRequestBodySize,
    websocket: websocketHandler,
    async fetch(req, srv): Promise<Response | undefined> {
      const url = new URL(req.url)
      const pathname = url.pathname
      const { ip, trustedProxy } = getClientIp(req, srv, config.trustProxy)
      reqContextMap.set(req, { ip, trustedProxy })
      const isApi = pathname.startsWith('/api/')
      const isMutating = req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH' || req.method === 'DELETE'

      // 0. Unauthenticated liveness/readiness probe for load balancers & orchestrators
      if (pathname === '/healthz') {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          return withSecurityHeaders(Response.json({ error: 'Method not allowed' }, { status: 405 }), true)
        }
        const health = await fetchHealthCheck(config)
        return withSecurityHeaders(
          Response.json(health, { status: health.status === 'ok' ? 200 : 503 }),
          true,
        )
      }

      const hostErr = checkHost(req, config, trustedProxy)
      if (hostErr) return withSecurityHeaders(hostErr, true)

      // 1. WebSocket upgrade at /ws (enforces rate-limit + origin + auth/token + per-IP limit)
      if (pathname === '/ws' && wsHub) {
        const wsAuth = authorizeWsUpgrade(req, ip, trustedProxy)
        if (wsAuth.error) return withSecurityHeaders(wsAuth.error, true)
        const upgradeOpts: { data: WsSocketData, headers?: Record<string, string> } = {
          data: { ip, channels: new Set<string>(), authenticated: wsAuth.authenticated, msgTimestamps: [] },
        }
        if (wsAuth.subprotocol) {
          upgradeOpts.headers = { 'Sec-WebSocket-Protocol': wsAuth.subprotocol }
        }
        const upgraded = srv.upgrade(req, upgradeOpts)
        if (upgraded) return undefined
        return withSecurityHeaders(new Response('WebSocket upgrade failed', { status: 400 }), true)
      }

      // 2. Outermost auth gate BEFORE every route (pages and /api/*)
      // Check rate limiter BEFORE hashing credentials!
      if (config.auth?.enabled) {
        const blocked = authRateLimiter.isBlocked(ip)
        if (blocked.blocked) {
          return withSecurityHeaders(
            rateLimitResponse('Too many authentication attempts', blocked.retryAfterSeconds),
            isApi,
          )
        }
        const authErr = checkRequestAuth(req, config.auth)
        if (authErr) {
          const rec = authRateLimiter.record(ip)
          if (!rec.allowed) {
            return withSecurityHeaders(
              rateLimitResponse('Too many authentication attempts', rec.retryAfterSeconds),
              isApi,
            )
          }
          return withSecurityHeaders(authErr, isApi)
        }
      }

      // 3. Mutation rate limiting
      if (isMutating) {
        const rec = mutationRateLimiter.record(ip)
        if (!rec.allowed) {
          return withSecurityHeaders(
            rateLimitResponse('Too many requests', rec.retryAfterSeconds),
            isApi,
          )
        }
        // Changing all jobs of a large queue takes as long as it takes
        srv.timeout(req, 0)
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

      // 6. Dashboard pages
      try {
        const page = await loadPage(pathname)
        if (page) {
          const fresh = req.headers.get('if-none-match') === page.etag
          return withSecurityHeaders(new Response(fresh ? null : page.html, {
            status: fresh ? 304 : 200,
            headers: {
              'Content-Type': 'text/html; charset=utf-8',
              'ETag': page.etag,
              'Cache-Control': `${assetCacheScope}, no-cache`,
            },
          }), false)
        }
      }
      catch (err) {
        console.error(`[bun-queue/devtools] Could not render ${pathname}:`, err)
        return withSecurityHeaders(
          new Response('<h1>Internal Server Error</h1>', {
            status: 500,
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          }),
          false,
        )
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
        const { ip, trustedProxy } = getClientIp(req, srv, config.trustProxy)
        const hostErr = checkHost(req, config, trustedProxy)
        if (hostErr) return withSecurityHeaders(hostErr, true)
        const wsAuth = authorizeWsUpgrade(req, ip, trustedProxy)
        if (wsAuth.error) return withSecurityHeaders(wsAuth.error, true)
        const upgradeOpts: { data: WsSocketData, headers?: Record<string, string> } = {
          data: { ip, channels: new Set<string>(), authenticated: wsAuth.authenticated, msgTimestamps: [] },
        }
        if (wsAuth.subprotocol) {
          upgradeOpts.headers = { 'Sec-WebSocket-Protocol': wsAuth.subprotocol }
        }
        const upgraded = srv.upgrade(req, upgradeOpts)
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

  const close = async (): Promise<void> => {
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
    await source?.close()
  }

  return {
    server,
    port: actualPort,
    host: config.host,
    wsUrl,
    broadcast: wsHub,
    close,
    [Symbol.asyncDispose]: close,
  }
}
