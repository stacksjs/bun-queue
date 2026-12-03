import type { DashboardConfig } from './types'
import { resolve } from 'node:path'
import { BroadcastServer } from 'ts-broadcasting'
import { createApiRoutes, fetchBatchById, fetchJobById, fetchJobGroups, fetchQueueById, resolveConfig } from './api'

type Handler = (req: Request) => Response | Promise<Response>

/** The package root: `src/` in a checkout, `dist/` once built, both one level down. */
const packageRoot = resolve(import.meta.dir, '..')

/**
 * The dashboard's JSON API for a Bun server: exact routes, plus a request hook
 * for the routes that carry an id (`/api/queues/:id`, `/api/jobs/:id`, ...).
 */
export function dashboardRequestHandlers(config: DashboardConfig): { routes: Record<string, Handler>, onRequest: (req: Request) => Response | Promise<Response> | null } {
  const resolved = resolveConfig(config)
  const api = createApiRoutes(resolved) as Record<string, Handler>
  const routes: Record<string, Handler> = Object.fromEntries(Object.entries(api).map(([path, handler]) => [path, (req: Request) => handler(req)]))

  const onRequest = (req: Request): Response | Promise<Response> | null => {
    const { pathname } = new URL(req.url)
    const notFound = (what: string): Response => Response.json({ error: `${what} not found` }, { status: 404 })

    const queue = pathname.match(/^\/api\/queues\/([^/]+)$/)
    if (queue && queue[1] !== 'metrics')
      return fetchQueueById(resolved, queue[1]).then(found => found ? Response.json(found) : notFound('Queue'))

    const job = pathname.match(/^\/api\/jobs\/([^/]+)$/)
    if (job && req.method === 'GET')
      return fetchJobById(resolved, job[1]).then(found => found ? Response.json(found) : notFound('Job'))

    const group = pathname.match(/^\/api\/groups\/([^/]+)$/)
    if (group)
      return fetchJobGroups(resolved).then((groups) => {
        const found = groups.find(candidate => candidate.id === group[1])
        return found ? Response.json(found) : notFound('Group')
      })

    const batch = pathname.match(/^\/api\/batches\/([^/]+)$/)
    if (batch)
      return fetchBatchById(resolved, batch[1]).then(found => found ? Response.json(found) : notFound('Batch'))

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

/** Relay each queue's job events to the dashboard's WebSocket channels. */
function relayQueueEvents(broadcast: BroadcastServer, queues: any[]): void {
  for (const queue of queues) {
    const name = queue.name
    for (const [event, message, dashboard] of QUEUE_EVENTS) {
      queue.events.on(event, (jobId: string, detail?: unknown) => {
        const data: Record<string, unknown> = { jobId, queue: name, timestamp: Date.now() }
        if (event === 'jobProgress') data.progress = detail
        if (event === 'jobFailed') data.error = detail instanceof Error ? detail.message : String(detail)
        broadcast.broadcast(`queue.${name}`, message, data)
        if (dashboard)
          broadcast.broadcast('dashboard', message, data)
      })
    }
    queue.events.on('batchAdded', (batchId: string, jobIds: string[]) => broadcast.broadcast('dashboard', 'batch.added', { batchId, jobCount: jobIds.length, queue: name, timestamp: Date.now() }))
    queue.events.on('batchCompleted', (batchId: string) => broadcast.broadcast('dashboard', 'batch.completed', { batchId, queue: name, timestamp: Date.now() }))
  }
}

/**
 * Serve the dashboard: its pages, its JSON API over the configured queues, and
 * live job events on a WebSocket (`broadcastPort`, default 6001; `false` turns
 * it off).
 */
export async function serveDashboard(options: DashboardConfig = {}): Promise<void> {
  const config = resolveConfig(options)
  if (options.broadcastPort !== false) {
    const broadcast = new BroadcastServer({ connections: { default: { driver: 'bun', host: '0.0.0.0', port: options.broadcastPort || 6001 } }, default: 'default', debug: false })
    await broadcast.start()
    relayQueueEvents(broadcast, config.queues || [])
  }

  const { routes, onRequest } = dashboardRequestHandlers(config)
  const { serve } = await import('bun-plugin-stx/serve')
  await serve({ patterns: [resolve(packageRoot, 'pages')], port: config.port, routes, onRequest })
}
