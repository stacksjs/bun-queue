import type { Job, QueueConfig } from '../src'
import { describe, expect, it } from 'bun:test'
import { JobBase, LockContentionError, QueueManager, QueueWorker, registerHandler, registerJob } from '../src'
import { scriptLoader } from '../src/commands'
import { describeBackends, waitFor } from './backends'

describeBackends('running jobs', ({ config, queue }) => {
  /** Make the next `times` calls of one script fail as a dropped connection would. */
  function failScript(name: string, times: number, afterRunning = false): () => void {
    const original = scriptLoader.execCommand.bind(scriptLoader)
    scriptLoader.execCommand = (async (client: any, script: any, keys: any, args: any) => {
      if (script !== name || times-- <= 0) return original(client, script, keys, args)
      if (afterRunning) await original(client, script, keys, args)
      throw new Error('Connection closed')
    }) as typeof scriptLoader.execCommand
    return () => {
      scriptLoader.execCommand = original
    }
  }

  it('returns jobs that outlast the shutdown timeout without using an attempt', async () => {
    const q = queue('shutdown')
    const reader = queue('shutdown')
    let reason: unknown
    q.process(1, (_, signal) => new Promise(() => {
      signal!.addEventListener('abort', () => {
        reason = signal!.reason
      })
    }))
    const job = await q.add('x', { attempts: 1 })
    await waitFor(async () => (await job.getState()) === 'active')
    await q.close({ timeout: 50 })

    expect((reason as Error).name).toBe('WorkerShutdownError')
    const stored = (await reader.getJob(job.id))!
    expect(await stored.getState()).toBe('waiting')
    expect(stored.attemptsMade).toBe(0)
  })

  for (const [title, replyLost] of [['fails', false], ['loses its reply', true]] as const) {
    it(`runs a job once when recording its completion ${title}`, async () => {
      const q = queue(`completion-${replyLost}`)
      const restore = failScript('moveToCompleted', 2, replyLost)
      try {
        let runs = 0
        const completed: string[] = []
        q.events.on('jobCompleted', id => completed.push(id))
        q.process(1, async () => ++runs)
        const job = await q.add('x')
        await waitFor(async () => (await job.getState()) === 'completed')
        await Bun.sleep(300)
        expect(runs).toBe(1)
        expect((await q.getJob(job.id))!.returnvalue).toBe(1)
        expect(completed.length).toBe(replyLost ? 0 : 1)
      }
      finally {
        restore()
      }
    })
  }

  it('still starts a claimed job after a failed write', async () => {
    const q = queue('start')
    const restore = failScript('startJob', 1)
    try {
      q.process(1, async () => 'ok')
      expect(await (await q.add('x')).waitUntilFinished(3000)).toBe('ok')
    }
    finally {
      restore()
    }
  })

  it('puts a job back when its lock is taken', async () => {
    const q = queue('contention')
    let runs = 0
    q.process(1, async (job) => {
      if (++runs === 1) throw new LockContentionError(job.id)
      return runs
    })
    const job = await q.add('x', { attempts: 1 })
    expect(await job.waitUntilFinished(4000)).toBe(2)
    expect((await q.getJob(job.id))!.attemptsMade).toBe(0)
  })

  it('reports the reason a job was cancelled for', async () => {
    const q = queue('cancel')
    q.process(1, () => new Promise(() => {}))
    const job = await q.add('x')
    await waitFor(async () => (await job.getState()) === 'active')
    await q.cancelJob(job.id, 'Changed my mind')
    await waitFor(async () => (await job.getState()) === 'failed')
    expect((await q.getJob(job.id))!.failedReason).toBe('Changed my mind')
  })

  it('frees a deduplication id before announcing that its job finished', async () => {
    const q = queue('dedup-order')
    q.process(1, async () => 'ok')
    for (let i = 0; i < 5; i++) {
      const job = await q.add('x', { deduplication: { id: 'one' } })
      expect(job.deduplicated).toBeFalsy()
      await job.waitUntilFinished(3000)
    }
  })

  describe('QueueWorker', () => {
    async function withWorker(
      name: string,
      options: Partial<QueueConfig>,
      run: (q: ReturnType<QueueManager['queue']>, worker: QueueWorker) => Promise<void>,
    ): Promise<void> {
      const manager = new QueueManager({
        default: 'main',
        connections: { main: { driver: 'redis', ...config, ...options } as any },
        failed: { driver: 'memory' },
      })
      const worker = new QueueWorker(manager, { queue: name, sleep: 5, memory: 0, logLevel: 'silent' })
      const q = manager.queue(name)
      try {
        await run(q, worker)
      }
      finally {
        await worker.stop(0, { wait: true, close: true, timeout: 50 })
        await manager.close()
      }
    }

    registerHandler('noop', () => 'ok')
    const noop = { type: 'handler', handlerName: 'noop' }

    it('fails expired and unprocessable jobs instead of losing them', async () => {
      await withWorker('qw-terminal', {}, async (q, worker) => {
        const expired = await q.add(noop, { ttl: 1 })
        const plain = await q.add({ hello: 'world' })
        await Bun.sleep(10)
        void worker.work()
        for (const [job, reason] of [[expired, 'expired'], [plain, 'neither a job class']] as Array<[Job, string]>) {
          await waitFor(async () => (await job.getState()) === 'failed')
          expect((await q.getJob(job.id))!.failedReason).toContain(reason)
        }
        expect((await q.getJobCounts()).active).toBe(0)
      })
    })

    it('keeps working when its listeners throw', async () => {
      await withWorker('qw-listeners', {}, async (q, worker) => {
        for (const event of ['jobProcessing', 'jobProcessed'] as const) {
          worker.on(event, () => {
            throw new Error('listener')
          })
        }
        void worker.work()
        for (let i = 0; i < 2; i++) expect(await (await q.add(noop)).waitUntilFinished(3000)).toBe('ok')
      })
    })

    it('cancels a running job from another process', async () => {
      let aborted = false
      registerHandler('hang', () => new Promise(() => {}))
      await withWorker('qw-cancel', { stalledThreshold: 150 }, async (q, worker) => {
        worker.on('jobFailed', () => {
          aborted = true
        })
        void worker.work()
        const job = await q.add({ type: 'handler', handlerName: 'hang' })
        await waitFor(async () => (await job.getState()) === 'active')
        const elsewhere = queue('qw-cancel')
        expect(await elsewhere.cancelJob(job.id, 'Stop')).toBe(true)
        await waitFor(() => aborted)
        expect((await q.getJob(job.id))!.failedReason).toBe('Stop')
      })
    })

    it('runs the queue hooks', async () => {
      const calls: string[] = []
      const hooks = {
        onBeforeProcess: () => void calls.push('before'),
        onAfterProcess: () => void calls.push('after'),
      }
      await withWorker('qw-hooks', { hooks }, async (q, worker) => {
        void worker.work()
        await (await q.add(noop)).waitUntilFinished(3000)
        await waitFor(() => calls.length === 2)
        expect(calls).toEqual(['before', 'after'])
      })
    })

    it('calls failed() once a job class times out for good', async () => {
      const failures: string[] = []
      class SlowJob extends JobBase {
        tries = 5
        timeout = 30
        failOnTimeout = true
        handle(): Promise<void> {
          return new Promise(() => {})
        }

        failed(error: Error): void {
          failures.push(error.name)
        }
      }
      registerJob(SlowJob)
      await withWorker('qw-timeout', {}, async (q, worker) => {
        void worker.work()
        const job = await q.dispatchJob(new SlowJob())
        await waitFor(async () => (await job.getState()) === 'failed')
        expect(failures).toEqual(['JobTimeoutError'])
        expect((await q.getJob(job.id))!.attemptsMade).toBe(1)
      })
    })
  })
})
