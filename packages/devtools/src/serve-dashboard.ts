import type { AuthConfig, DashboardConfig } from './types'
import { timingSafeEqual } from 'node:crypto'
import { resolve } from 'node:path'
import { BroadcastServer } from 'ts-broadcasting'
import {
  createApiRoutes,
  deleteJobById,
  fetchBatchById,
  fetchBatchJobs,
  fetchJobById,
  fetchJobGroupById,
  fetchJobGroupJobs,
  fetchQueueById,
  getQueuesFromConfig,
  resolveConfig,
  retryJobById,
} from './api'

export type RequestHandler = (req: Request) => Response | Promise<Response>

export interface DashboardServerHandle {
  close: () => Promise<void>
}

const packageRoot = resolve(import.meta.dir, '..')

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

/**
 * Verify optional HTTP Basic authentication with timing-safe credential comparison.
 */
export function checkRequestAuth(req: Request, auth?: AuthConfig): Response | null {
  if (!auth?.enabled) return null

  const expectedUser = auth.username || ''
  const expectedPass = auth.password || ''
  const header = req.headers.get('authorization') || ''

  if (!header.startsWith('Basic ')) {
    return new Response(JSON.stringify({ error: 'Authentication required' }), {
      status: 401,
      headers: {
        'Content-Type': 'application/json',
        'WWW-Authenticate': 'Basic realm="bun-queue-dashboard"',
      },
    })
  }

  try {
    const decoded = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8')
    const sep = decoded.indexOf(':')
    if (sep === -1) {
      return Response.json({ error: 'Invalid credentials' }, { status: 401 })
    }
    const user = decoded.slice(0, sep)
    const pass = decoded.slice(sep + 1)
    if (!safeEqual(user, expectedUser) || !safeEqual(pass, expectedPass)) {
      return Response.json({ error: 'Invalid credentials' }, { status: 401 })
    }
    return null
  }
  catch {
    return Response.json({ error: 'Invalid authorization header' }, { status: 401 })
  }
}

/**
 * Guard mutating HTTP requests against cross-origin CSRF.
 */
function checkSameOrigin(req: Request): Response | null {
  const origin = req.headers.get('origin')
  if (!origin) return null
  try {
    const reqUrl = new URL(req.url)
    const originUrl = new URL(origin)
    if (originUrl.origin !== reqUrl.origin) {
      return Response.json({ error: 'Cross-origin mutation rejected' }, { status: 403 })
    }
  }
  catch {
    return Response.json({ error: 'Invalid Origin header' }, { status: 403 })
  }
  return null
}

function safeDecodeParam(raw: string): string | null {
  try {
    return decodeURIComponent(raw)
  }
  catch {
    return null
  }
}

/**
 * Build the dashboard's JSON API handlers with authentication, origin validation,
 * proper URL decoding, and full dynamic CRUD endpoints.
 */
export function dashboardRequestHandlers(config: DashboardConfig): {
  routes: Record<string, RequestHandler>
  onRequest: (req: Request) => Response | Promise<Response> | null
} {
  const resolved = resolveConfig(config)
  const api = createApiRoutes(resolved)

  const routes: Record<string, RequestHandler> = Object.fromEntries(
    Object.entries(api).map(([path, handler]) => [
      path,
      (req: Request): Response | Promise<Response> => {
        const authErr = checkRequestAuth(req, resolved.auth)
        if (authErr) return authErr
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          return Response.json({ error: 'Method not allowed' }, { status: 405 })
        }
        return handler(req)
      },
    ]),
  )

  const onRequest = (req: Request): Response | Promise<Response> | null => {
    const { pathname } = new URL(req.url)

    // Enforce auth on all dashboard routes when auth is enabled
    const authErr = checkRequestAuth(req, resolved.auth)
    if (authErr) return authErr

    if (!pathname.startsWith('/api/')) {
      return null
    }

    const notFound = (what: string): Response => Response.json({ error: `${what} not found` }, { status: 404 })
    const badRequest = (msg: string): Response => Response.json({ error: msg }, { status: 400 })
    const methodNotAllowed = (): Response => Response.json({ error: 'Method not allowed' }, { status: 405 })

    // POST /api/jobs/:id/retry
    const jobRetry = pathname.match(/^\/api\/jobs\/([^/]+)\/retry$/)
    if (jobRetry) {
      if (req.method !== 'POST') return methodNotAllowed()
      const csrfErr = checkSameOrigin(req)
      if (csrfErr) return csrfErr
      const id = safeDecodeParam(jobRetry[1])
      if (!id) return badRequest('Invalid job ID encoding')
      return retryJobById(resolved, id)
        .then(ok => ok ? Response.json({ retried: true, id }) : notFound('Job'))
        .catch(err => Response.json({ error: err instanceof Error ? err.message : 'Retry failed' }, { status: 500 }))
    }

    // GET / DELETE /api/jobs/:id
    const jobMatch = pathname.match(/^\/api\/jobs\/([^/]+)$/)
    if (jobMatch) {
      const id = safeDecodeParam(jobMatch[1])
      if (!id) return badRequest('Invalid job ID encoding')
      if (req.method === 'GET') {
        return fetchJobById(resolved, id)
          .then(found => found ? Response.json(found) : notFound('Job'))
          .catch(err => Response.json({ error: err instanceof Error ? err.message : 'Fetch failed' }, { status: 500 }))
      }
      if (req.method === 'DELETE') {
        const csrfErr = checkSameOrigin(req)
        if (csrfErr) return csrfErr
        return deleteJobById(resolved, id)
          .then(deleted => deleted ? Response.json({ deleted: true, id }) : notFound('Job'))
          .catch(err => Response.json({ error: err instanceof Error ? err.message : 'Delete failed' }, { status: 500 }))
      }
      return methodNotAllowed()
    }

    // GET /api/queues/:id
    const queueMatch = pathname.match(/^\/api\/queues\/([^/]+)$/)
    if (queueMatch && queueMatch[1] !== 'metrics') {
      if (req.method !== 'GET') return methodNotAllowed()
      const id = safeDecodeParam(queueMatch[1])
      if (!id) return badRequest('Invalid queue ID encoding')
      return fetchQueueById(resolved, id)
        .then(found => found ? Response.json(found) : notFound('Queue'))
        .catch(err => Response.json({ error: err instanceof Error ? err.message : 'Fetch failed' }, { status: 500 }))
    }

    // GET /api/groups/:id/jobs
    const groupJobsMatch = pathname.match(/^\/api\/groups\/([^/]+)\/jobs$/)
    if (groupJobsMatch) {
      if (req.method !== 'GET') return methodNotAllowed()
      const id = safeDecodeParam(groupJobsMatch[1])
      if (!id) return badRequest('Invalid group ID encoding')
      return fetchJobGroupJobs(resolved, id)
        .then(jobs => Response.json(jobs))
        .catch(err => Response.json({ error: err instanceof Error ? err.message : 'Fetch failed' }, { status: 500 }))
    }

    // GET /api/groups/:id
    const groupMatch = pathname.match(/^\/api\/groups\/([^/]+)$/)
    if (groupMatch) {
      if (req.method !== 'GET') return methodNotAllowed()
      const id = safeDecodeParam(groupMatch[1])
      if (!id) return badRequest('Invalid group ID encoding')
      return fetchJobGroupById(resolved, id)
        .then(found => found ? Response.json(found) : notFound('Group'))
        .catch(err => Response.json({ error: err instanceof Error ? err.message : 'Fetch failed' }, { status: 500 }))
    }

    // GET /api/batches/:id/jobs
    const batchJobsMatch = pathname.match(/^\/api\/batches\/([^/]+)\/jobs$/)
    if (batchJobsMatch) {
      if (req.method !== 'GET') return methodNotAllowed()
      const id = safeDecodeParam(batchJobsMatch[1])
      if (!id) return badRequest('Invalid batch ID encoding')
      return fetchBatchJobs(resolved, id)
        .then(jobs => Response.json(jobs))
        .catch(err => Response.json({ error: err instanceof Error ? err.message : 'Fetch failed' }, { status: 500 }))
    }

    // GET /api/batches/:id
    const batchMatch = pathname.match(/^\/api\/batches\/([^/]+)$/)
    if (batchMatch) {
      if (req.method !== 'GET') return methodNotAllowed()
      const id = safeDecodeParam(batchMatch[1])
      if (!id) return badRequest('Invalid batch ID encoding')
      return fetchBatchById(resolved, id)
        .then(found => found ? Response.json(found) : notFound('Batch'))
        .catch(err => Response.json({ error: err instanceof Error ? err.message : 'Fetch failed' }, { status: 500 }))
    }

    return null
  }

  return { routes, onRequest }
}

const QUEUE_EVENTS: Array<[event: string, name: string, dashboard: boolean]> = [
  ['jobAdded', 'job.added', true],
  ['jobCompleted', 'job.completed', true],
  ['jobFailed', 'job.failed', true],
  ['jobActive', 'job.active', true],
  ['jobProgress', 'job.progress', false],
  ['jobStalled', 'job.stalled', true],
  ['jobRemoved', 'job.removed', true],
]

/**
 * Relay each queue's job events to the dashboard's WebSocket channels.
 * Returns a cleanup function that detaches every registered event listener.
 */
export function relayQueueEvents(broadcast: Pick<BroadcastServer, 'broadcast'>, queues: any[]): () => void {
  const detachFns: Array<() => void> = []

  for (const queue of queues) {
    if (!queue?.events) continue
    const name = String(queue.name)

    for (const [event, message, dashboard] of QUEUE_EVENTS) {
      const listener = (jobId: string, detail?: unknown): void => {
        const data: Record<string, unknown> = { jobId, queue: name, timestamp: Date.now() }
        if (event === 'jobProgress') data.progress = detail
        if (event === 'jobFailed') {
          data.error = detail instanceof Error ? detail.message : 'Job failed'
        }
        broadcast.broadcast(`queue.${name}`, message, data)
        if (dashboard) {
          broadcast.broadcast('dashboard', message, data)
        }
      }
      queue.events.on(event, listener)
      detachFns.push(() => queue.events.off(event, listener))
    }

    const onBatchAdded = (batchId: string, jobIds: string[]): void => {
      broadcast.broadcast('dashboard', 'batch.added', { batchId, jobCount: jobIds.length, queue: name, timestamp: Date.now() })
    }
    const onBatchCompleted = (batchId: string): void => {
      broadcast.broadcast('dashboard', 'batch.completed', { batchId, queue: name, timestamp: Date.now() })
    }

    queue.events.on('batchAdded', onBatchAdded)
    queue.events.on('batchCompleted', onBatchCompleted)
    detachFns.push(
      () => queue.events.off('batchAdded', onBatchAdded),
      () => queue.events.off('batchCompleted', onBatchCompleted),
    )
  }

  return () => {
    for (const detach of detachFns.splice(0)) {
      detach()
    }
  }
}

/**
 * Serve the dashboard: its pages, its JSON API over the configured queues, and
 * live job events on a WebSocket bound to `config.host` (default `127.0.0.1`).
 */
export async function serveDashboard(options: DashboardConfig = {}): Promise<DashboardServerHandle> {
  const config = resolveConfig(options)
  let broadcast: BroadcastServer | null = null
  let detachRelay: (() => void) | null = null

  if (options.broadcastPort !== false) {
    const port = options.broadcastPort ?? 6001
    broadcast = new BroadcastServer({
      connections: {
        default: {
          driver: 'bun',
          host: config.host,
          port,
        },
      },
      default: 'default',
      debug: false,
    })
    await broadcast.start()
    detachRelay = relayQueueEvents(broadcast, getQueuesFromConfig(config))
  }

  const { routes, onRequest } = dashboardRequestHandlers(config)
  const { serve } = await import('bun-plugin-stx/serve')
  const serverHandle: any = await serve({
    patterns: [resolve(packageRoot, 'pages')],
    port: config.port,
    routes,
    onRequest,
  })

  return {
    close: async (): Promise<void> => {
      if (detachRelay) {
        detachRelay()
        detachRelay = null
      }
      if (broadcast && typeof (broadcast as any).stop === 'function') {
        await (broadcast as any).stop()
      }
      if (serverHandle && typeof serverHandle.stop === 'function') {
        serverHandle.stop()
      }
    },
  }
}
