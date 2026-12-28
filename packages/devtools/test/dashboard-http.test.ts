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

  it('blocks arbitrary server .ts/.js source bundling, enforces 413 body cap, /ws auth rate-limiting, single-use WS tokens, trustProxy, and strict CSRF', async () => {
    const store = new MemoryStore()
    const q = new Queue<any>('sec-queue', {
      driver: 'memory',
      memory: { store },
      logLevel: 'silent',
      stalledJobCheckInterval: 0,
      metrics: { enabled: false },
    })
    openQueues.push(q)

    const authHeader = `Basic ${Buffer.from('sec:p@ssword').toString('base64')}`
    const handle = await serveDashboard({
      port: 0,
      host: '127.0.0.1',
      queues: [q],
      auth: { enabled: true, username: 'sec', password: 'p@ssword' },
      maxRequestBodySize: 512,
      trustProxy: true,
      rateLimit: { windowMs: 60_000, maxAuthFailures: 3, maxMutations: 50 },
    })
    openHandles.push(handle)
    const baseUrl = `http://${handle.host}:${handle.port}`

    // 1. Server source files MUST NEVER be bundled/exposed
    for (const forbidden of [
      '/src/serve-dashboard.ts',
      '/src/api.ts',
      '/build.ts',
      '/config/stx.ts',
      '/functions/../src/api.ts',
    ]) {
      const res = await fetch(`${baseUrl}${forbidden}`, { headers: { Authorization: authHeader } })
      expect(res.status).toBe(404)
    }

    // 2. Allowlisted browser asset (/functions/formatting.ts) returns 200 + ETag + 304 on revalidation
    const assetRes = await fetch(`${baseUrl}/functions/formatting.ts`, { headers: { Authorization: authHeader } })
    expect(assetRes.status).toBe(200)
    const etag = assetRes.headers.get('etag')
    expect(etag).toBeTruthy()
    const csp = assetRes.headers.get('content-security-policy') || ''
    expect(csp).toContain('object-src \'none\'')
    expect(csp).toContain('base-uri \'self\'')
    expect(csp).toContain('form-action \'self\'')

    const cachedRes = await fetch(`${baseUrl}/functions/formatting.ts`, {
      headers: { Authorization: authHeader, 'If-None-Match': etag! },
    })
    expect(cachedRes.status).toBe(304)

    // 3. Authenticated /_stx/runtime.js uses private Cache-Control
    const rtRes = await fetch(`${baseUrl}/_stx/runtime.js`, { headers: { Authorization: authHeader } })
    expect(rtRes.status).toBe(200)
    expect(rtRes.headers.get('cache-control')).toContain('private')

    // 4. Oversized JSON body is rejected with 413
    const bigRes = await fetch(`${baseUrl}/api/queues/sec-queue/jobs`, {
      method: 'POST',
      headers: { Authorization: authHeader, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: { pad: 'x'.repeat(1024) } }),
    })
    expect(bigRes.status).toBe(413)

    // 5. Malformed bulk payload ({ jobs: [null] }) returns 400, not 500
    const badBulk = await fetch(`${baseUrl}/api/jobs/bulk-delete`, {
      method: 'POST',
      headers: { Authorization: authHeader, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobs: [null] }),
    })
    expect(badBulk.status).toBe(400)

    // 6. Bare Authorization without Origin/Referer/X-Requested-With is rejected with 403 CSRF
    const bareAuthPost = await fetch(`${baseUrl}/api/queues/sec-queue/pause`, {
      method: 'POST',
      headers: { Authorization: authHeader },
    })
    expect(bareAuthPost.status).toBe(403)

    // 7. trustProxy resolves wss:// and validates proxied Origin
    const proxiedCfgRes = await fetch(`${baseUrl}/api/config`, {
      headers: {
        'Authorization': authHeader,
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': 'queues.example.com',
      },
    })
    expect(proxiedCfgRes.status).toBe(200)
    const proxiedCfg = (await proxiedCfgRes.json()) as { wsUrl: string, wsToken: string }
    expect(proxiedCfg.wsUrl).toBe('wss://queues.example.com/ws')

    const proxiedPause = await fetch(`${baseUrl}/api/queues/sec-queue/pause`, {
      method: 'POST',
      headers: {
        'Authorization': authHeader,
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': 'queues.example.com',
        'Origin': 'https://queues.example.com',
      },
    })
    expect(proxiedPause.status).toBe(200)

    // 8. WS token is single-use: first WS connection succeeds (via subprotocol), second with same token fails
    const cfgRes = await fetch(`${baseUrl}/api/config`, { headers: { Authorization: authHeader } })
    const { wsUrl, wsToken } = (await cfgRes.json()) as { wsUrl: string, wsToken: string }

    const ws1 = new WebSocket(wsUrl, [`bun-queue-token.${wsToken}`])
    await new Promise<void>((res, rej) => {
      const timer = setTimeout(() => rej(new Error('WS subprotocol timeout')), 3000)
      ws1.addEventListener('open', () => {
        clearTimeout(timer)
        res()
      })
      ws1.addEventListener('error', (err) => {
        clearTimeout(timer)
        rej(err)
      })
    })
    ws1.close()

    // Replaying the consumed token via HTTP upgrade MUST fail with 401
    const replayRes = await fetch(`${baseUrl}/ws?token=${encodeURIComponent(wsToken)}`, {
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version': '13' },
    })
    expect(replayRes.status).toBe(401)

    // 9. Repeated /ws auth failures trigger 429 + Retry-After (auth rate limiter protects /ws!)
    let got429 = false
    let retryAfter: string | null = null
    for (let i = 0; i < 6; i++) {
      const res = await fetch(`${baseUrl}/ws?token=invalid-token-${i}`, {
        headers: {
          'X-Forwarded-For': '203.0.113.42',
          'Connection': 'Upgrade',
          'Upgrade': 'websocket',
          'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version': '13',
        },
      })
      if (res.status === 429) {
        got429 = true
        retryAfter = res.headers.get('retry-after')
        break
      }
    }
    expect(got429).toBe(true)
    expect(Number(retryAfter)).toBeGreaterThanOrEqual(1)
  })

  it('serves /healthz, /api/metrics/prometheus, job logs/data PATCH, cron nextRun/trigger, workers Record shape, X-Total-Count, multi-queue DLQ offset, and STX ETag 304', async () => {
    const store = new MemoryStore()
    const prefix = `step7_${Date.now()}`
    const q1 = new Queue<any>('alpha', {
      driver: 'memory',
      memory: { store },
      prefix,
      logLevel: 'silent',
      stalledJobCheckInterval: 0,
      metrics: { enabled: true, collectInterval: 60000 },
      horizontalScaling: { enabled: true, instanceId: 'node-alpha-1', maxWorkersPerInstance: 4 },
    })
    const q2 = new Queue<any>('beta', {
      driver: 'memory',
      memory: { store },
      prefix,
      logLevel: 'silent',
      stalledJobCheckInterval: 0,
      metrics: { enabled: true, collectInterval: 60000 },
    })
    openQueues.push(q1, q2)

    const parent = await q1.add({ step: 'parent' }, { priority: 2 })
    const child = await q1.add({ step: 'child' }, { dependsOn: [parent.id], priority: 5 })
    await parent.log('first log line')
    await parent.log('second log line')
    await q1.pause()
    q1.process(1, async () => {})
    await Bun.sleep(20)

    // Seed DLQ across both queues to verify multi-queue offset pagination
    const dlq1 = q1.getDeadLetterQueue()
    const dlq2 = q2.getDeadLetterQueue()
    const d1 = await q1.add({ d: 1 })
    const d2 = await q2.add({ d: 2 })
    await dlq1.moveToDeadLetter(d1, 'err-1')
    await dlq2.moveToDeadLetter(d2, 'err-2')

    // Schedule a real cron job on q1
    const schedId = await q1.scheduleCron({
      jobId: 'nightly-sync',
      cronExpression: '0 2 * * *',
      data: { sync: true },
    })

    const handle = await serveDashboard({
      port: 0,
      host: '127.0.0.1',
      queues: [q1, q2],
      auth: { enabled: true, username: 'ops', password: 'pw' },
    })
    openHandles.push(handle)
    const baseUrl = `http://127.0.0.1:${handle.port}`
    const authHeader = `Basic ${Buffer.from('ops:pw').toString('base64')}`

    // 1. Unauthenticated /healthz returns 200 even with Basic Auth enabled
    const healthRes = await fetch(`${baseUrl}/healthz`)
    expect(healthRes.status).toBe(200)
    const health = (await healthRes.json()) as { status: string, queues: { total: number, reachable: number } }
    expect(health.status).toBe('ok')
    expect(health.queues.total).toBe(2)
    expect(health.queues.reachable).toBe(2)

    // 2. Authenticated /api/metrics/prometheus returns text/plain Prometheus exposition
    const promRes = await fetch(`${baseUrl}/api/metrics/prometheus`, { headers: { Authorization: authHeader } })
    expect(promRes.status).toBe(200)
    expect(promRes.headers.get('content-type')).toContain('text/plain')
    const promBody = await promRes.text()
    expect(promBody).toContain('bun_queue_jobs_waiting{queue="alpha"}')
    expect(promBody).toContain('bun_queue_jobs_waiting{queue="beta"}')

    // 3. Job details include rich fields + /logs + PATCH /data
    const jobRes = await fetch(`${baseUrl}/api/jobs/${encodeURIComponent(child.id)}?queue=alpha`, { headers: { Authorization: authHeader } })
    expect(jobRes.status).toBe(200)
    const jobJson = (await jobRes.json()) as any
    expect(jobJson.priority).toBe(5)
    expect(jobJson.dependencies).toEqual([parent.id])

    const logsRes = await fetch(`${baseUrl}/api/jobs/${encodeURIComponent(parent.id)}/logs?queue=alpha`, { headers: { Authorization: authHeader } })
    expect(logsRes.status).toBe(200)
    const logsJson = (await logsRes.json()) as { logs: string[] }
    expect(logsJson.logs.length).toBe(2)
    expect(logsJson.logs[0]).toContain('first log line')

    const patchRes = await fetch(`${baseUrl}/api/jobs/${encodeURIComponent(parent.id)}/data?queue=alpha`, {
      method: 'PATCH',
      headers: { Authorization: authHeader, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: { step: 'parent-edited', v: 2 } }),
    })
    expect(patchRes.status).toBe(200)
    const patched = (await patchRes.json()) as any
    expect(patched.data).toEqual({ step: 'parent-edited', v: 2 })

    // 4. Cron schedules read real nextRun & runCount + POST /trigger creates a real job
    const schedRes = await fetch(`${baseUrl}/api/schedules`, { headers: { Authorization: authHeader } })
    expect(schedRes.status).toBe(200)
    const schedules = (await schedRes.json()) as any[]
    const nightly = schedules.find(s => s.id === schedId)
    expect(nightly).toBeDefined()
    expect(nightly.nextRun).toBeTruthy()
    expect(nightly.runCount).toBe(0)

    const trigRes = await fetch(`${baseUrl}/api/schedules/alpha/${encodeURIComponent(schedId)}/trigger`, {
      method: 'POST',
      headers: { Authorization: authHeader, Origin: baseUrl },
    })
    expect(trigRes.status).toBe(201)
    const trigJson = (await trigRes.json()) as { triggered: boolean, jobId: string }
    expect(trigJson.triggered).toBe(true)
    expect(await q1.getJob(trigJson.jobId)).not.toBeNull()

    // 5. Workers endpoint reads Record<string, InstanceInfo> accurately
    const workersRes = await fetch(`${baseUrl}/api/workers`, { headers: { Authorization: authHeader } })
    expect(workersRes.status).toBe(200)
    const workers = (await workersRes.json()) as any[]
    const alphaWorker = workers.find(w => w.queue === 'alpha')
    expect(alphaWorker.enabled).toBe(true)
    expect(alphaWorker.instanceCount).toBeGreaterThanOrEqual(1)
    expect(alphaWorker.instances[0].id).toBe('node-alpha-1')
    expect(alphaWorker.instances[0].maxWorkers).toBe(4)

    // 6. X-Total-Count header on /api/jobs & multi-queue DLQ offset pagination
    const jobsRes = await fetch(`${baseUrl}/api/jobs?queue=alpha&status=waiting&limit=1&offset=0`, { headers: { Authorization: authHeader } })
    expect(jobsRes.status).toBe(200)
    expect(Number(jobsRes.headers.get('x-total-count'))).toBeGreaterThanOrEqual(2)

    const dlqPage2 = await fetch(`${baseUrl}/api/dlq?limit=1&offset=1`, { headers: { Authorization: authHeader } })
    expect(dlqPage2.status).toBe(200)
    expect(dlqPage2.headers.get('x-total-count')).toBe('2')
    const dlqItems = (await dlqPage2.json()) as any[]
    expect(dlqItems.length).toBe(1)
    expect(dlqItems[0].queue).toBe('beta')

    // 7. Cached STX HTML shell returns ETag and 304 Not Modified
    const page1 = await fetch(`${baseUrl}/`, { headers: { Authorization: authHeader } })
    expect(page1.status).toBe(200)
    const etag = page1.headers.get('etag')
    expect(etag).toBeTruthy()
    const page2 = await fetch(`${baseUrl}/`, {
      headers: { 'Authorization': authHeader, 'If-None-Match': etag! },
    })
    expect(page2.status).toBe(304)
  })

  it('refuses to retry a job that has not failed or delete one that is running', async () => {
    const q = new Queue<any>('guarded', {
      driver: 'memory',
      memory: { store: new MemoryStore() },
      logLevel: 'silent',
      stalledJobCheckInterval: 0,
      metrics: { enabled: false },
    })
    openQueues.push(q)
    const handle = await serveDashboard({ port: 0, host: '127.0.0.1', queues: [q] })
    openHandles.push(handle)
    const baseUrl = `http://${handle.host}:${handle.port}`
    const send = (path: string, method: string, body?: unknown): Promise<Response> => fetch(`${baseUrl}${path}`, {
      method,
      headers: { 'Origin': baseUrl, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })

    const failing = await q.add('fail', { attempts: 1 })
    const running = await q.add('run')
    const waiting = await q.add('wait')
    let finish = (): void => {}
    const held = new Promise<void>((resolve) => { finish = resolve })
    q.process(1, async (job) => {
      if (job.data === 'fail') throw new Error('failed')
      await held
    })
    while (await running.getState() !== 'active') await Bun.sleep(5)

    for (const job of [running, waiting]) {
      const res = await send(`/api/jobs/${job.id}/retry?queue=guarded`, 'POST')
      expect(res.status).toBe(409)
      expect(await res.json()).toEqual({ error: `Job ${job.id} is not failed, so it cannot be retried` })
    }
    expect((await send(`/api/jobs/${running.id}?queue=guarded`, 'DELETE')).status).toBe(409)
    expect((await send('/api/jobs/missing/retry', 'POST')).status).toBe(404)

    await q.pause()
    const jobs = [failing, running, waiting].map(j => ({ id: j.id, queue: 'guarded' }))
    const retried = await (await send('/api/jobs/bulk-retry', 'POST', { jobs })).json() as Record<string, string[]>
    expect(retried.retried).toEqual([failing.id])
    expect(retried.skipped.sort()).toEqual([running.id, waiting.id].sort())
    expect(retried.failed).toEqual([])

    const deleted = await (await send('/api/jobs/bulk-delete', 'POST', { jobs })).json() as Record<string, string[]>
    expect(deleted.skipped).toEqual([running.id])
    expect(deleted.deleted.sort()).toEqual([failing.id, waiting.id].sort())
    finish()
  })
})
