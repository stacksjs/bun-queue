import { expect, it } from 'bun:test'
import { FailedJobManager, QueueManager } from '../src'
import { describeBackends, waitFor } from './backends'

describeBackends('retryJob', ({ queue }) => {
  it('retries every failed job, the oldest first', async () => {
    const q = queue('retry-all')
    const ran: number[] = []
    let broken = true
    q.process(1, async (job) => {
      if (broken) throw new Error('nope')
      ran.push(job.data)
    })
    const numbers = Array.from({ length: 60 }, (_, n) => n)
    for (const n of numbers) await q.add(n, { attempts: 1 })
    await waitFor(async () => (await q.getJobCounts()).failed === 60)

    broken = false
    expect(await q.retryAllFailed()).toBe(60)
    await waitFor(() => ran.length === 60)
    expect(ran).toEqual(numbers)
    expect(await q.retryAllFailed()).toBe(0)
  })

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

describeBackends('re-enqueueing a dead job', ({ config, queue }) => {
  const options = { attempts: 1, ttl: 60_000, deduplication: { id: 'x', ttl: 60_000 } }

  it('republishes a dead-lettered job inside its own dedup window', async () => {
    const q = queue('dlq-dedup')
    const job = await q.add('payload', { ...options, deadLetter: true })
    q.process(1, async () => { throw new Error('always fails') })
    const dlq = q.getDeadLetterQueue()
    await waitFor(async () => await dlq.count() === 1)

    await q.pause()
    const republished = await dlq.republishJob(job.id)
    expect(republished?.deduplicated).toBeUndefined()
    expect(republished?.expiresAt).toBeUndefined()
    expect((await q.getJobs('waiting')).map(j => j.data)).toEqual(['payload'])
    expect(await dlq.count()).toBe(0)
  })

  it('retries a recorded failure inside its dedup window', async () => {
    const manager = new QueueManager({ default: 'main', connections: { main: { ...config } } } as any)
    const target = manager.connection('main').queue('recorded')
    await target.add('payload', options)
    target.process(1, async () => { throw new Error('always fails') })
    await waitFor(async () => (await target.getJobCounts()).failed === 1)
    await target.pause()

    const failed = new FailedJobManager(config.driver!, { queueConfig: config, queueManager: manager, prefix: `${config.prefix}:failed` })
    await failed.log('main', 'recorded', JSON.stringify('payload'), new Error('failed'), options)
    const [record] = await failed.all()
    expect(await failed.retry(record.id)).toBe(true)
    expect((await target.getJobs('waiting')).map(j => j.data)).toEqual(['payload'])
    failed.close()
    await manager.closeAll()
  })
})
