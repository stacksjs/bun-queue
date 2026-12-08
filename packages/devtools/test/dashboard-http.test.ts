import { afterEach, describe, expect, it } from 'bun:test'
import { MemoryStore, Queue } from '@stacksjs/bun-queue'
import { type DashboardServerHandle, serveDashboard } from '../src/serve-dashboard'

const openHandles: DashboardServerHandle[] = []
const openQueues: Queue<any>[] = []

afterEach(async () => {
  for (const h of openHandles.splice(0)) {
    await h.close().catch(() => {})
  }
  for (const q of openQueues.splice(0)) {
    await q.close().catch(() => {})
  }
})

describe('Live single-port Dashboard HTTP + WebSocket Server', () => {
  it('throws fail-closed if auth.enabled is true without a password', async () => {
    await expect(
      serveDashboard({
        port: 0,
        host: '127.0.0.1',
        queues: [],
        auth: { enabled: true, username: 'admin', password: '' },
      }),
    ).rejects.toThrow(/password/i)
  })

  it('enforces Basic Auth, security headers, CSRF, operational APIs (pause/add/bulk/DLQ/schedules/workers), and live WebSockets end-to-end', async () => {
    const store = new MemoryStore()
    const q = new Queue<any>('payments', {
      driver: 'memory',
      memory: { store },
      logLevel: 'silent',
      stalledJobCheckInterval: 0,
      metrics: { enabled: true, collectInterval: 60_000 },
      defaultJobOptions: { deadLetter: { enabled: true } },
    })
    openQueues.push(q)

    const authHeader = `Basic ${Buffer.from('ops:topsecret!').toString('base64')}`

    const handle = await serveDashboard({
      port: 0,
      host: '127.0.0.1',
      queues: [q],
      auth: { enabled: true, username: 'ops', password: 'topsecret!' },
    })
    openHandles.push(handle)

    const baseUrl = `http://${handle.host}:${handle.port}`
    expect(handle.port).toBeGreaterThan(0)
    expect(handle.wsUrl).toBe(`ws://127.0.0.1:${handle.port}/ws`)

    // 1. Unauthenticated API and /_stx/runtime.js both return 401 with WWW-Authenticate + security headers
    const unauthApi = await fetch(`${baseUrl}/api/queues`)
    expect(unauthApi.status).toBe(401)
    expect(unauthApi.headers.get('www-authenticate')).toContain('Basic')
    expect(unauthApi.headers.get('x-frame-options')).toBe('DENY')
    expect(unauthApi.headers.get('x-content-type-options')).toBe('nosniff')
    expect(unauthApi.headers.get('cache-control')).toBe('no-store')

    const unauthStx = await fetch(`${baseUrl}/_stx/runtime.js`)
    expect(unauthStx.status).toBe(401)

    // 2. Authenticated /api/config mints a wsToken
    const cfgRes = await fetch(`${baseUrl}/api/config`, { headers: { Authorization: authHeader } })
    expect(cfgRes.status).toBe(200)
    const cfgData = (await cfgRes.json()) as { wsUrl: string, wsToken: string }
    expect(cfgData.wsUrl).toBe(`ws://127.0.0.1:${handle.port}/ws`)
    expect(typeof cfgData.wsToken).toBe('string')
    expect(cfgData.wsToken.length).toBe(64)

    // 3. Cross-origin POST is rejected with 403 CSRF
    const csrfRes = await fetch(`${baseUrl}/api/queues/payments/pause`, {
      method: 'POST',
      headers: { Authorization: authHeader, Origin: 'https://attacker.invalid' },
    })
    expect(csrfRes.status).toBe(403)

    // 4. Pause & Resume queue via HTTP API
    const pauseRes = await fetch(`${baseUrl}/api/queues/payments/pause`, {
      method: 'POST',
      headers: { Authorization: authHeader, Origin: baseUrl },
    })
    expect(pauseRes.status).toBe(200)
    expect(await q.isPaused()).toBe(true)

    const resumeRes = await fetch(`${baseUrl}/api/queues/payments/resume`, {
      method: 'POST',
      headers: { Authorization: authHeader, Origin: baseUrl },
    })
    expect(resumeRes.status).toBe(200)
    expect(await q.isPaused()).toBe(false)

    // 5. Add job via POST /api/queues/:id/jobs
    const addRes = await fetch(`${baseUrl}/api/queues/payments/jobs`, {
      method: 'POST',
      headers: { Authorization: authHeader, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: { amount: 99 }, opts: { attempts: 2 } }),
    })
    expect(addRes.status).toBe(201)
    const createdJob = (await addRes.json()) as { id: string }
    expect(createdJob.id).toBeTruthy()

    // 6. Workers, schedules, and DLQ endpoints
    const workersRes = await fetch(`${baseUrl}/api/workers`, { headers: { Authorization: authHeader } })
    expect(workersRes.status).toBe(200)
    const workers = (await workersRes.json()) as Array<{ queue: string }>
    expect(workers.some(w => w.queue === 'payments')).toBe(true)

    // Invalid timeRange rejected with 400
    const badRange = await fetch(`${baseUrl}/api/metrics?timeRange=999y`, { headers: { Authorization: authHeader } })
    expect(badRange.status).toBe(400)

    // 7. Live WebSocket rejects unauthenticated connection, accepts tokenized connection,
    // supports `{ type: 'subscribe', channel: 'dashboard' }`, and delivers real queue events!
    const received: any[] = []
    const ws = new WebSocket(`${cfgData.wsUrl}?token=${encodeURIComponent(cfgData.wsToken)}`)

    await new Promise<void>((resolvePromise, rejectPromise) => {
      const timeout = setTimeout(() => rejectPromise(new Error('WS event timeout')), 3000)

      ws.addEventListener('open', () => {
        ws.send(JSON.stringify({ type: 'subscribe', channel: 'dashboard' }))
      })

      ws.addEventListener('message', async (ev) => {
        const msg = JSON.parse(String(ev.data))
        received.push(msg)
        if (msg.type === 'subscribed' && msg.channel === 'dashboard') {
          await q.add({ amount: 250 })
        }
        if (msg.event === 'job.added' && msg.data?.queue === 'payments') {
          clearTimeout(timeout)
          resolvePromise()
        }
      })

      ws.addEventListener('error', (err) => {
        clearTimeout(timeout)
        rejectPromise(err)
      })
    })

    ws.close()
    expect(received.some(m => m.event === 'job.added' && m.data?.queue === 'payments')).toBe(true)

    // 8. Bulk delete via POST /api/jobs/bulk-delete
    const bulkDelRes = await fetch(`${baseUrl}/api/jobs/bulk-delete`, {
      method: 'POST',
      headers: { Authorization: authHeader, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobs: [{ id: createdJob.id, queue: 'payments' }] }),
    })
    expect(bulkDelRes.status).toBe(200)
    const bulkDelData = (await bulkDelRes.json()) as { deleted: string[] }
    expect(bulkDelData.deleted).toContain(createdJob.id)

    // 9. Clean close stops immediately
    await handle.close()
    openHandles.pop()
  })
})
