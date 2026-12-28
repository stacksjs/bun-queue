import { expect, it } from 'bun:test'
import { describeBackends, waitFor } from './backends'

describeBackends('retryJob', ({ queue }) => {
  it('leaves waiting, active and completed jobs alone', async () => {
    const q = queue('retry-guard')
    let runs = 0
    let finish = (): void => {}
    const held = new Promise<void>((resolve) => { finish = resolve })

    const waiting = await q.add('waiting', { deduplication: { id: 'x' } })
    expect(await q.retryJob(waiting.id)).toBeNull()
    expect((await q.getJobs('waiting')).map(j => j.id)).toEqual([waiting.id])

    q.process(1, async () => {
      runs += 1
      await held
    })
    await waitFor(() => runs === 1)
    expect(await q.retryJob(waiting.id)).toBeNull()
    expect(await waiting.getState()).toBe('active')

    finish()
    await waitFor(async () => await waiting.getState() === 'completed')
    expect(await q.retryJob(waiting.id)).toBeNull()
    await Bun.sleep(50)
    expect(runs).toBe(1)
  })

  it('retries a failed job under its own id', async () => {
    const q = queue('retry-failed')
    let runs = 0
    const job = await q.add('flaky', { attempts: 1 })
    q.process(1, async () => {
      runs += 1
      if (runs === 1) throw new Error('first run fails')
      return 'ok'
    })
    await waitFor(async () => await job.getState() === 'failed')
    expect((await q.retryJob(job.id))?.id).toBe(job.id)
    await waitFor(async () => await job.getState() === 'completed')
    expect(runs).toBe(2)
  })

  it('runs a retried job that was cancelled or had expired', async () => {
    const q = queue('retry-cancelled')
    const cancelled = await q.add('cancelled')
    await q.cancelJob(cancelled.id)
    const expired = await q.add('expired', { ttl: 1 })
    await Bun.sleep(10)

    const ran: string[] = []
    q.process(1, async (job) => { ran.push(job.data) })
    await waitFor(async () => (await q.getJobCounts()).failed === 2)
    expect(ran).toEqual([])

    await q.retryJob(cancelled.id)
    await q.retryJob(expired.id)
    await waitFor(async () => (await q.getJobCounts()).completed === 2)
    expect(ran.sort()).toEqual(['cancelled', 'expired'])
  })
})
