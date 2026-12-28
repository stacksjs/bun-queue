import { expect, it } from 'bun:test'
import { QueueFullError } from '../src'
import { describeBackends } from './backends'

describeBackends('enqueue', ({ queue }) => {
  const dedup = { deduplication: { id: 'x' } }

  it('accepts a dedup id again once its pending job is removed or drained', async () => {
    const q = queue('dedup-release')
    const removed = await q.add(1, dedup)
    await removed.remove()

    const drained = await q.add(2, dedup)
    expect(drained.id).not.toBe(removed.id)
    expect((await q.getJobCounts()).waiting).toBe(1)

    await q.drain()
    const next = await q.add(3, dedup)
    expect(next.deduplicated).toBeUndefined()
    expect((await q.getJob(next.id))?.data).toBe(3)
  })

  it('gives back a dedup window when its job is removed before running', async () => {
    const q = queue('dedup-window')
    const throttled = { deduplication: { id: 'x', ttl: 60_000 } }
    await (await q.add(1, throttled)).remove()
    await q.add(2, throttled)
    expect((await q.getJobCounts()).waiting).toBe(1)
  })

  it('reserves nothing when the job is rejected', async () => {
    const q = queue('dedup-reject')
    await expect(q.add(1, { ...dedup, ttl: -1 })).rejects.toThrow(/ttl/)
    await expect(q.add(1, { ...dedup, expiresAt: Number.NaN })).rejects.toThrow(/expiresAt/)

    const full = queue('dedup-full', { maxQueueSize: 1 })
    const only = await full.add(1)
    await expect(full.add(2, dedup)).rejects.toThrow(QueueFullError)
    await only.remove()

    for (const target of [q, full]) {
      await target.add(3, dedup)
      expect((await target.getJobCounts()).waiting).toBe(1)
    }
  })

  it('takes over a dedup id left behind by a job that no longer exists', async () => {
    const q = queue('dedup-abandoned')
    await q.ensureReady()
    await q.redisClient.send('SET', [q.getKey('dedup:x'), 'gone'])
    const job = await q.add(1, dedup)
    expect(job.id).not.toBe('gone')
    expect((await q.getJobCounts()).waiting).toBe(1)
  })

  it('marks the job returned for a duplicate', async () => {
    const q = queue('dedup-flag')
    const first = await q.add(1, dedup)
    const second = await q.add(2, dedup)
    expect(first.deduplicated).toBeUndefined()
    expect(second.id).toBe(first.id)
    expect(second.deduplicated).toBe(true)
  })

  it('releases the unique lock of a removed job', async () => {
    const q = queue('unique-release')
    const job = { handle() {}, uniqueId: () => 'only' } as any
    await (await q.dispatchJob(job)).remove()
    await q.dispatchJob(job)
    expect((await q.getJobCounts()).waiting).toBe(1)
  })

  it('never exceeds maxQueueSize under concurrent adds', async () => {
    const reject = queue('cap-reject', { maxQueueSize: 10 })
    const results = await Promise.allSettled(Array.from({ length: 60 }, (_, i) => reject.add(i)))
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(10)
    expect((await reject.getJobCounts()).waiting).toBe(10)

    const drop = queue('cap-drop', { maxQueueSize: 10, overflowPolicy: 'dropOldest' })
    for (let i = 0; i < 15; i++) await drop.add(i, i === 0 ? dedup : undefined)
    expect((await drop.getJobs('waiting')).map(j => j.data)).toEqual([5, 6, 7, 8, 9, 10, 11, 12, 13, 14])
    expect((await drop.add('again', dedup)).deduplicated).toBeUndefined()
  })
})
