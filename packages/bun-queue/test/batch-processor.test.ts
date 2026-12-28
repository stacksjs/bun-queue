import type { Job } from '../src'
import { expect, it } from 'bun:test'
import { BatchProcessor } from '../src'
import { describeBackends, waitFor } from './backends'

describeBackends('BatchProcessor', ({ queue }) => {
  const double = async (jobs: Job<{ n: number }>[]): Promise<number[]> => jobs.map(job => job.data.n * 2)
  const items = (count: number): Array<{ n: number }> => Array.from({ length: count }, (_, i) => ({ n: i + 1 }))

  it('goes on with a batch whose process died', async () => {
    const dying = queue<{ n: number }>('crash', { stalledThreshold: 60 })
    const first = new BatchProcessor(dying)
    const { id } = await first.createBatch(items(3), { batchSize: 1 })
    // Keeps silent after the first chunk, like a process that is gone
    Reflect.set(first, 'startHeartbeat', () => undefined)
    let calls = 0
    const { promise: never } = Promise.withResolvers<number[]>()
    const lost = first.processBatch(id, async jobs => ++calls > 1 ? never : double(jobs))
    lost.catch(() => {})
    await waitFor(() => calls === 2)

    const second = new BatchProcessor(dying)
    await expect(second.processBatch(id, double)).rejects.toThrow('from status "active"')
    await Bun.sleep(70)
    const seen: number[] = []
    const results = await second.processBatch(id, async (jobs) => {
      seen.push(...jobs.map(job => job.data.n))
      return double(jobs)
    })
    expect(seen).toEqual([2, 3])
    expect(results).toEqual([2, 4, 6])
    expect((await second.getBatch(id))!.status).toBe('completed')
  })

  it('keeps a batch while it is slow', async () => {
    const q = queue<{ n: number }>('slow', { stalledThreshold: 60 })
    const { id } = await new BatchProcessor(q).createBatch(items(1))
    const running = new BatchProcessor(q).processBatch(id, async (jobs) => {
      await Bun.sleep(150)
      return double(jobs)
    })
    await Bun.sleep(110)
    await expect(new BatchProcessor(q).processBatch(id, double)).rejects.toThrow('from status "active"')
    expect(await running).toEqual([2])
  })

  it('stays cancelled, also when another process did it', async () => {
    const q = queue<{ n: number }>('cancel', { stalledThreshold: 60, defaultJobOptions: { deadLetter: { enabled: true } } })
    const here = new BatchProcessor(q)
    const there = new BatchProcessor(q)
    const { id } = await here.createBatch(items(2), { batchSize: 1 })
    let aborted = false
    const running = there.processBatch(id, async (jobs, signal) => {
      signal!.addEventListener('abort', () => (aborted = true))
      await Bun.sleep(200)
      return double(jobs)
    })
    running.catch(() => {})
    await waitFor(async () => (await here.getBatch(id))!.status === 'active')
    expect(await here.cancelBatch(id, 'not needed')).toBe(true)
    await expect(running).rejects.toThrow('not needed')
    expect(aborted).toBe(true)
    expect((await here.getBatch(id))!.status).toBe('cancelled')
    expect(await here.cancelBatch(id)).toBe(false)

    const waiting = await here.createBatch(items(2))
    expect(await here.cancelBatch(waiting.id)).toBe(true)
    expect((await q.getJobCounts()).failed).toBe(4)
    expect(await q.getDeadLetterQueue().count()).toBe(0)
    await expect(here.processBatch(waiting.id, double)).rejects.toThrow('from status "cancelled"')
  })

  it('tries again and dead-letters as its options say', async () => {
    const q = queue<{ n: number }>('retry')
    const processor = new BatchProcessor(q)
    const options = { batchSize: 2, attempts: 3, backoff: { type: 'fixed', delay: 1 }, deadLetter: true } as const
    const good = await processor.createBatch(items(3), options)
    let calls = 0
    const flaky = async (jobs: Job<{ n: number }>[]): Promise<number[]> => {
      if (++calls < 3) throw new Error('later')
      return double(jobs)
    }
    expect(await processor.processBatch(good.id, flaky)).toEqual([2, 4, 6])
    expect(calls).toBe(4)
    expect((await processor.getBatchJobs(good.id)).map(job => job.attemptsMade)).toEqual([2, 2, 0])

    const bad = await processor.createBatch(items(2), options)
    await expect(processor.processBatch(bad.id, async () => {
      throw new Error('never')
    })).rejects.toThrow('never')
    expect(await q.getDeadLetterQueue().count()).toBe(2)
  })
})
