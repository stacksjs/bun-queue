import { afterEach, describe, expect, it } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { BatchProcessor, MemoryStore, Queue, QueueGroup, QueueManager } from '@stacksjs/bun-queue'
import {
  createApiRoutes,
  fetchBatches,
  fetchDashboardStats,
  fetchDependencyGraph,
  fetchJobGroups,
  fetchJobs,
  fetchMetrics,
  fetchQueues,
  resolveConfig,
} from '../src/api'
import { buildRedisUrl, parseArgs, parseRedisHostPort } from '../src/cli'
import { dashboardRequestHandlers, relayQueueEvents } from '../src/serve-dashboard'
import { JobStatus } from '../src/types'

const openQueues: Queue<any>[] = []

afterEach(async () => {
  for (const q of openQueues.splice(0)) {
    await q.close().catch(() => {})
  }
})

describe('bun-queue-dashboard', () => {
  describe('resolveConfig', () => {
    it('should use default values when no config provided', () => {
      const config = resolveConfig({})
      expect(config.port).toBe(4400)
      expect(config.host).toBe('127.0.0.1')
      expect(config.refreshInterval).toBe(5000)
    })

    it('should allow overriding defaults', () => {
      const config = resolveConfig({ port: 9000, host: '0.0.0.0' })
      expect(config.port).toBe(9000)
      expect(config.host).toBe('0.0.0.0')
    })
  })

  describe('createApiRoutes (mock fallback when queues omitted)', () => {
    it('should create all API route handlers including /api/config', () => {
      const routes = createApiRoutes({})
      expect(routes['/api/config']).toBeDefined()
      expect(routes['/api/stats']).toBeDefined()
      expect(routes['/api/queues']).toBeDefined()
      expect(routes['/api/queues/metrics']).toBeDefined()
      expect(routes['/api/jobs']).toBeDefined()
      expect(routes['/api/groups']).toBeDefined()
      expect(routes['/api/batches']).toBeDefined()
      expect(routes['/api/dependencies']).toBeDefined()
      expect(routes['/api/metrics']).toBeDefined()
    })

    it('should return wsUrl from /api/config', async () => {
      const routes = createApiRoutes({ broadcastPort: 6123, host: 'localhost' })
      const res = await routes['/api/config'](new Request('http://localhost/api/config'))
      const data = await res.json()
      expect(data.wsUrl).toBe('ws://localhost:6123/ws')

      const noWsRoutes = createApiRoutes({ broadcastPort: false })
      const noWsData = await (await noWsRoutes['/api/config'](new Request('http://localhost/api/config'))).json()
      expect(noWsData.wsUrl).toBeNull()
    })

    it('should reject invalid ?status= filter with 400', async () => {
      const routes = createApiRoutes({})
      const res = await routes['/api/jobs'](new Request('http://localhost/api/jobs?status=../../secret'))
      expect(res.status).toBe(400)
    })

    it('should filter mock jobs with non-empty assertions', async () => {
      const completed = await fetchJobs({}, undefined, JobStatus.COMPLETED)
      expect(completed.length).toBeGreaterThan(0)
      expect(completed.every(j => j.status === JobStatus.COMPLETED)).toBe(true)

      const emailJobs = await fetchJobs({}, 'queue_email')
      expect(emailJobs.length).toBeGreaterThan(0)
      expect(emailJobs.every(j => j.queue === 'Email Queue')).toBe(true)
    })

    it('should return metrics for 24h, 7d, 30d', async () => {
      expect((await fetchMetrics({}, '24h')).timestamps.length).toBe(24)
      expect((await fetchMetrics({}, '7d')).timestamps.length).toBe(7)
      expect((await fetchMetrics({}, '30d')).timestamps.length).toBe(30)
    })
  })

  describe('real queue integration (memory driver)', () => {
    it('does NOT fall back to mock data when queues: [] is explicitly passed', async () => {
      expect(await fetchQueues({ queues: [] })).toEqual([])
      expect(await fetchJobs({ queues: [] })).toEqual([])
      expect(await fetchJobGroups({ queues: [] })).toEqual([])
      expect(await fetchBatches({ queues: [] })).toEqual([])
      expect((await fetchDashboardStats({ queues: [] })).totalJobs).toBe(0)
    })

    it('reads real queues, jobs, dependencies, batches, groups, and excludes paused flag from totalJobs', async () => {
      const store = new MemoryStore()
      const q = new Queue('emails', {
        driver: 'memory',
        memory: { store },
        logLevel: 'silent',
        stalledJobCheckInterval: 0,
        metrics: { enabled: true, collectInterval: 60_000 },
      })
      openQueues.push(q)

      const j1 = await q.add({ to: 'a@test.com' }, { jobId: 'job:alpha:1' })
      const j2 = await q.add({ to: 'b@test.com' }, { dependsOn: j1.id })
      await q.pause()

      // Create real group and batch
      const group = new QueueGroup('queue', q.redisClient)
      await group.addQueue(q, { name: 'transactional' })

      const bp = new BatchProcessor(q)
      const batch = await bp.createBatch([{ to: 'c@test.com' }])

      const cfg = { queues: [q] }
      const queues = await fetchQueues(cfg)
      expect(queues.length).toBe(1)
      expect(queues[0].status).toBe('paused')
      // Only j1 is waiting (j2 is in dependency-wait, batch job is isolated); paused flag MUST NOT inflate total!
      expect(queues[0].jobCount).toBe(1)

      const stats = await fetchDashboardStats(cfg)
      expect(stats.totalJobs).toBe(1)
      expect(stats.uptime).toBeGreaterThanOrEqual(0)

      const graph = await fetchDependencyGraph(cfg)
      expect(graph.nodes.some(n => n.id === j1.id)).toBe(true)

      const groups = await fetchJobGroups(cfg)
      expect(groups.length).toBe(1)
      expect(groups[0].name).toBe('transactional')

      const batches = await fetchBatches(cfg)
      expect(batches.length).toBe(1)
      expect(batches[0].id).toBe(batch.id)
      expect(j2.dependencies).toEqual([j1.id])
    })

    it('enforces Basic Auth, same-origin CSRF, encoded IDs, retry, delete, batch/group jobs, and HTTP methods', async () => {
      const store = new MemoryStore()
      const q = new Queue('orders', {
        driver: 'memory',
        memory: { store },
        logLevel: 'silent',
        stalledJobCheckInterval: 0,
        metrics: { enabled: false },
      })
      openQueues.push(q)

      const job = await q.add({ order: 1 }, { jobId: 'ord:100/a' })
      await job.moveToFailed(new Error('card failed'))

      const authHeader = `Basic ${Buffer.from('admin:s3cr3t').toString('base64')}`
      const { routes, onRequest } = dashboardRequestHandlers({
        queues: [q],
        auth: { enabled: true, username: 'admin', password: 's3cr3t' },
      })

      // Unauthenticated request rejected with 401
      const unauthRes = await routes['/api/queues'](new Request('http://localhost:4400/api/queues'))
      expect(unauthRes.status).toBe(401)

      // Wrong password rejected with 401
      const badAuthRes = await routes['/api/queues'](new Request('http://localhost:4400/api/queues', {
        headers: { Authorization: `Basic ${Buffer.from('admin:wrong').toString('base64')}` },
      }))
      expect(badAuthRes.status).toBe(401)

      // Encoded job ID decoded properly on GET
      const encodedId = encodeURIComponent(job.id)
      const getRes = await onRequest(new Request(`http://localhost:4400/api/jobs/${encodedId}`, {
        headers: { Authorization: authHeader },
      }))
      expect(getRes!.status).toBe(200)
      expect((await getRes!.json()).id).toBe(job.id)

      // Cross-origin POST /retry rejected with 403 CSRF
      const csrfRes = await onRequest(new Request(`http://localhost:4400/api/jobs/${encodedId}/retry`, {
        method: 'POST',
        headers: { Authorization: authHeader, Origin: 'https://evil.example.com' },
      }))
      expect(csrfRes!.status).toBe(403)

      // Same-origin POST /retry succeeds and moves job back to waiting
      const retryRes = await onRequest(new Request(`http://localhost:4400/api/jobs/${encodedId}/retry`, {
        method: 'POST',
        headers: { Authorization: authHeader, Origin: 'http://localhost:4400' },
      }))
      expect(retryRes!.status).toBe(200)
      expect((await q.getJobCounts()).waiting).toBe(1)

      // Same-origin DELETE removes job
      const delRes = await onRequest(new Request(`http://localhost:4400/api/jobs/${encodedId}`, {
        method: 'DELETE',
        headers: { Authorization: authHeader, Origin: 'http://localhost:4400' },
      }))
      expect(delRes!.status).toBe(200)
      expect(await q.getJob(job.id)).toBeNull()

      // Wrong HTTP method returns 405
      const methodRes = await onRequest(new Request('http://localhost:4400/api/queues/orders', {
        method: 'DELETE',
        headers: { Authorization: authHeader },
      }))
      expect(methodRes!.status).toBe(405)
    })

    it('relayQueueEvents forwards events and cleanly detaches listeners on cleanup', async () => {
      const manager = new QueueManager({
        default: 'memory',
        connections: {
          memory: { driver: 'memory', logLevel: 'silent', stalledJobCheckInterval: 0, metrics: { enabled: false } },
        },
      })
      const q = manager.connection('memory').queue('events-q')
      openQueues.push(q)

      const messages: Array<{ channel: string, event: string }> = []
      const fakeBroadcast = {
        broadcast: (channel: string, event: string) => {
          messages.push({ channel, event })
        },
      }

      const detach = relayQueueEvents(fakeBroadcast, [q])
      await q.add({ x: 1 })
      expect(messages.some(m => m.event === 'job.added' && m.channel === 'dashboard')).toBe(true)

      const countBeforeDetach = messages.length
      detach()
      await q.add({ x: 2 })
      expect(messages.length).toBe(countBeforeDetach)
    })
  })

  describe('CLI argument parsing & URL encoding', () => {
    it('parses IPv6, URL-encodes passwords with special chars, and rejects invalid ports', () => {
      expect(parseRedisHostPort('[::1]:6380')).toEqual({ host: '[::1]', port: 6380 })
      expect(parseRedisHostPort('redis://user:p@ss@host:6379/2').url).toBe('redis://user:p@ss@host:6379/2')

      const url = buildRedisUrl({
        redisHost: '127.0.0.1',
        redisPort: 6379,
        redisPassword: 'p@ss:word/1#2',
        redisDb: 3,
      })
      expect(url).toBe('redis://:p%40ss%3Aword%2F1%232@127.0.0.1:6379/3')

      const parsed = parseArgs(['--port', '8080', '--host', '127.0.0.1', '--queues', 'emails, billing'])
      expect(parsed.port).toBe(8080)
      expect(parsed.host).toBe('127.0.0.1')
      expect(parsed.queues).toEqual(['emails', 'billing'])

      expect(() => parseArgs(['--port', 'not-a-number'])).toThrow()
    })
  })

  describe('.stx template hygiene smoke checks', () => {
    it('contains zero mangled :class syntax, zero innerHTML assignments, and zero window.__BQ_WS_URL', () => {
      const root = resolve(import.meta.dir, '..')
      const files: string[] = []
      const walk = (dir: string) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const full = join(dir, entry.name)
          if (entry.isDirectory()) walk(full)
          else if (entry.name.endsWith('.stx')) files.push(full)
        }
      }
      walk(join(root, 'pages'))
      walk(join(root, 'partials'))
      walk(join(root, 'components'))

      expect(files.length).toBeGreaterThan(8)
      for (const file of files) {
        const src = readFileSync(file, 'utf8')
        expect(src).not.toMatch(/\.innerHTML\s*=/)
        expect(src).not.toContain('__BQ_WS_URL')
        expect(src).not.toMatch(/:class=['"][^'"]*\{\s*\}[^'"]*===/)
        expect(src).not.toMatch(/confirm\(/)
        expect(src).not.toMatch(/\bsetInterval\s*\(/)
        expect(src).not.toMatch(/\bdocument\./)
        expect(src).not.toMatch(/\bwindow\./)
        expect(src).not.toMatch(/\blocalStorage\./)
      }

      // Realtime helper must authenticate via subprotocol, never URL ?token= query string
      const realtimeSrc = readFileSync(join(root, 'functions', 'realtime.ts'), 'utf8')
      expect(realtimeSrc).toContain('bun-queue-token.')
      expect(realtimeSrc).not.toContain('?token=')
      expect(realtimeSrc).not.toContain('&token=')
    })
  })
})
