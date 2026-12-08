import { describe, expect, it } from 'bun:test'
import {
  BUNDLED_SCRIPTS,
  encodePriorityScore,
  executeBundledScriptSync,
  FailedJobManager,
  FlowProducer,
  generateTraceparent,
  MemoryStore,
  priorityScoreRange,
  Queue,
  QueueFullError,
  QueueManager,
  ScriptLoader,
  toError,
} from '../src'

function uniquePrefix(tag: string): string {
  return `p5_${tag}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
}

describe('Phase 5: Enterprise Production Capabilities', () => {
  it('supports Explicit Resource Management via Symbol.asyncDispose and Symbol.dispose', async () => {
    const prefix = uniquePrefix('dispose')
    let capturedQueue: Queue<any> | null = null
    {
      await using queue = new Queue('disposable', { driver: 'memory', prefix, logLevel: 'silent' })
      capturedQueue = queue
      await queue.add({ ok: true })
      expect(queue.isClosed()).toBe(false)
    }
    expect(capturedQueue!.isClosed()).toBe(true)

    {
      await using manager = new QueueManager({
        default: 'memory',
        connections: { memory: { driver: 'memory', prefix: `${prefix}_mgr`, logLevel: 'silent' } },
      })
      const q = manager.queue('auto-close')
      await q.add({ x: 1 })
      using failed = new FailedJobManager('memory', { prefix: `${prefix}_failed`, queueConfig: { driver: 'memory', logLevel: 'silent' } })
      expect(await failed.count()).toBe(0)
    }
  })

  it('supports TTL deduplication (throttle), debounce+replace, and job-lifetime dedup', async () => {
    const store = new MemoryStore()
    const prefix = uniquePrefix('dedup')
    await using queue = new Queue<{ v: number }>('dedup-q', {
      driver: 'memory',
      memory: { store },
      prefix,
      logLevel: 'silent',
    })

    // 1. Throttle mode with TTL: second enqueue within TTL returns existing job
    const j1 = await queue.add({ v: 1 }, { deduplication: { id: 'sync-user-1', ttl: 80 } })
    const j2 = await queue.add({ v: 2 }, { deduplication: { id: 'sync-user-1', ttl: 80 } })
    expect(j2.id).toBe(j1.id)
    expect((await queue.getJobCounts()).waiting).toBe(1)

    // After TTL expires, a new job with the same dedup id is accepted
    await Bun.sleep(100)
    const j3 = await queue.add({ v: 3 }, { deduplication: { id: 'sync-user-1', ttl: 80 } })
    expect(j3.id).not.toBe(j1.id)
    expect((await queue.getJobCounts()).waiting).toBe(2)

    // 2. Debounce + replace mode: updates existing job data & extends TTL
    const d1 = await queue.add({ v: 10 }, { delay: 500, deduplication: { id: 'deb-1', ttl: 200, extend: true, replace: true } })
    const d2 = await queue.add({ v: 99 }, { delay: 500, deduplication: { id: 'deb-1', ttl: 200, extend: true, replace: true } })
    expect(d2.id).toBe(d1.id)
    const refreshed = await queue.getJob(d1.id)
    expect(refreshed?.data).toEqual({ v: 99 })

    // 3. Job-lifetime dedup (no TTL): released automatically when job completes
    await using q2 = new Queue<{ n: number }>('dedup-life', {
      driver: 'memory',
      memory: { store },
      prefix,
      logLevel: 'silent',
    })
    const l1 = await q2.add({ n: 1 }, { deduplication: { id: 'life-1' } })
    const l2 = await q2.add({ n: 2 }, { deduplication: { id: 'life-1' } })
    expect(l2.id).toBe(l1.id)

    q2.process(1, async job => job.data.n * 2)
    expect(await l1.waitUntilFinished(2000)).toBe(2)

    // Now that l1 completed, dedup lock was released so a fresh job is accepted
    const l3 = await q2.add({ n: 3 }, { deduplication: { id: 'life-1' } })
    expect(l3.id).not.toBe(l1.id)
    expect(await l3.waitUntilFinished(2000)).toBe(6)
  })

  it('fails jobs whose TTL / expiresAt deadline passed before execution without invoking handler', async () => {
    const prefix = uniquePrefix('ttl')
    await using queue = new Queue<{ msg: string }>('ttl-q', {
      driver: 'memory',
      prefix,
      logLevel: 'silent',
    })

    const expiredJob = await queue.add({ msg: 'too-late' }, { ttl: 30, attempts: 3 })
    const freshJob = await queue.add({ msg: 'on-time' }, { ttl: 5000 })

    await Bun.sleep(50)

    const ran: string[] = []
    queue.process(2, async (job) => {
      ran.push(job.data.msg)
      return job.data.msg
    })

    expect(await freshJob.waitUntilFinished(2000)).toBe('on-time')
    await expect(expiredJob.waitUntilFinished(2000)).rejects.toThrow(/expired/i)
    expect(ran).toEqual(['on-time'])

    const reloaded = await queue.getJob(expiredJob.id)
    expect(reloaded?.failedReason).toMatch(/expired/i)
  })

  it('cancels both queued jobs and actively running in-flight jobs via queue.cancelJob()', async () => {
    const prefix = uniquePrefix('cancel')
    await using queue = new Queue<{ kind: string }>('cancel-q', {
      driver: 'memory',
      prefix,
      logLevel: 'silent',
    })

    // 1. Cancel a waiting job before any worker starts
    const waitingJob = await queue.add({ kind: 'waiting' })
    expect(await queue.cancelJob(waitingJob.id, 'cancelled-while-queued')).toBe(true)
    expect(await waitingJob.getState()).toBe('failed')
    expect((await queue.getJob(waitingJob.id))?.failedReason).toBe('cancelled-while-queued')
    // Cancelling an already-failed job returns false
    expect(await queue.cancelJob(waitingJob.id)).toBe(false)

    // 2. Cancel an actively executing job and verify its AbortSignal fires immediately
    let sawAbort = false
    const activeJob = await queue.add({ kind: 'running' }, { attempts: 3 })
    let startedResolve!: () => void
    const startedPromise = new Promise<void>((resolve) => { startedResolve = resolve })

    queue.process(1, async (_job, signal) => {
      startedResolve()
      signal?.addEventListener('abort', () => { sawAbort = true })
      await Bun.sleep(500)
      return 'should-not-finish'
    })

    await startedPromise
    expect(await queue.cancelJob(activeJob.id, 'cancelled-in-flight')).toBe(true)
    await expect(activeJob.waitUntilFinished(2000)).rejects.toThrow('cancelled-in-flight')
    expect(sawAbort).toBe(true)
    // Cancelled jobs are terminal and must NOT retry
    expect((await queue.getJobCounts()).waiting).toBe(0)
  })

  it('enforces maxQueueSize backpressure for both reject and dropOldest policies', async () => {
    const prefix = uniquePrefix('cap')
    await using rejectQ = new Queue<{ i: number }>('reject-q', {
      driver: 'memory',
      prefix,
      logLevel: 'silent',
      maxQueueSize: 2,
      overflowPolicy: 'reject',
    })

    await rejectQ.add({ i: 1 })
    await rejectQ.add({ i: 2 })
    await expect(rejectQ.add({ i: 3 })).rejects.toThrow(QueueFullError)

    await using dropQ = new Queue<{ i: number }>('drop-q', {
      driver: 'memory',
      prefix,
      logLevel: 'silent',
      maxQueueSize: 2,
      overflowPolicy: 'dropOldest',
    })

    const j1 = await dropQ.add({ i: 1 })
    const j2 = await dropQ.add({ i: 2 })
    const j3 = await dropQ.add({ i: 3 })

    expect((await dropQ.getJobCounts()).waiting).toBe(2)
    expect(await dropQ.getJob(j1.id)).toBeNull()
    expect(await dropQ.getJob(j2.id)).not.toBeNull()
    expect(await dropQ.getJob(j3.id)).not.toBeNull()
  })

  it('runs OpenTelemetry lifecycle hooks and propagates W3C traceparent/tracestate', async () => {
    const prefix = uniquePrefix('otel')
    const hookTrace: string[] = []
    const observedTraces: Array<string | undefined> = []

    const tp = generateTraceparent()
    expect(tp).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)

    await using queue = new Queue<{ fail?: boolean }>('otel-q', {
      driver: 'memory',
      prefix,
      logLevel: 'silent',
      hooks: {
        onBeforeAdd: ({ options }) => {
          hookTrace.push('beforeAdd')
          if (!options.traceparent) options.traceparent = tp
        },
        onBeforeProcess: ({ trace }) => {
          hookTrace.push('beforeProcess')
          observedTraces.push(trace?.traceparent)
        },
        onAfterProcess: ({ result, durationMs, trace }) => {
          hookTrace.push(`afterProcess:${result}:${durationMs >= 0}`)
          observedTraces.push(trace?.traceparent)
        },
        onError: ({ error, trace }) => {
          hookTrace.push(`error:${error.message}`)
          observedTraces.push(trace?.traceparent)
        },
      },
    })

    const okJob = await queue.add({ fail: false }, { tracestate: 'vendor=1' })
    const errJob = await queue.add({ fail: true }, { attempts: 1 })

    queue.process(1, async (job) => {
      if (job.data.fail) throw new Error('otel-boom')
      return 'ok'
    })

    expect(await okJob.waitUntilFinished(2000)).toBe('ok')
    await expect(errJob.waitUntilFinished(2000)).rejects.toThrow('otel-boom')

    expect(hookTrace).toContain('beforeAdd')
    expect(hookTrace).toContain('beforeProcess')
    expect(hookTrace).toContain('afterProcess:ok:true')
    expect(hookTrace).toContain('error:otel-boom')
    expect(observedTraces.every(t => t === tp)).toBe(true)
  })

  it('executes FlowProducer parent-child trees with getChildrenValues(), getFlow(), getJobsBatch(), and exports utilities', async () => {
    const store = new MemoryStore()
    const prefix = uniquePrefix('flow')
    const tp = generateTraceparent()

    await using queue = new Queue<{ role: string, val?: number }>('flow-q', {
      driver: 'memory',
      memory: { store },
      prefix,
      logLevel: 'silent',
    })

    await using flow = new FlowProducer({ queues: { 'flow-q': queue } })

    const tree = await flow.add({
      queueName: 'flow-q',
      data: { role: 'parent' },
      opts: { traceparent: tp },
      children: [
        { queueName: 'flow-q', data: { role: 'child', val: 10 } },
        { queueName: 'flow-q', data: { role: 'child', val: 32 } },
      ],
    })

    expect(tree.children?.length).toBe(2)
    expect(tree.children![0].job.traceparent).toBe(tp)
    expect(tree.job.dependencies?.length).toBe(2)

    const inspected = await flow.getFlow({ id: tree.job.id, queueName: 'flow-q' })
    expect(inspected?.children?.length).toBe(2)

    // Verify getJobsBatch positional alignment including missing IDs
    const batchLoaded = await queue.getJobsBatch([tree.children![0].job.id, 'nonexistent-id', tree.job.id])
    expect(batchLoaded[0]?.id).toBe(tree.children![0].job.id)
    expect(batchLoaded[1]).toBeNull()
    expect(batchLoaded[2]?.id).toBe(tree.job.id)

    queue.process(2, async (job) => {
      if (job.data.role === 'child') {
        return job.data.val
      }
      const childValues = await job.getChildrenValues<number>()
      return Object.values(childValues).reduce((a, b) => a + b, 0)
    })

    const parentResult = await tree.job.waitUntilFinished(3000)
    expect(parentResult).toBe(42)

    // Verify Phase 5 utility exports
    expect(BUNDLED_SCRIPTS.dedupAcquire.numberOfKeys).toBe(1)
    expect(typeof ScriptLoader).toBe('function')
    expect(typeof executeBundledScriptSync).toBe('function')
    expect(priorityScoreRange(5)[0]).toBeLessThanOrEqual(encodePriorityScore(5))
    expect(toError('str').message).toBe('str')
  })
})
