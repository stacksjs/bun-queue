import { expect, it } from 'bun:test'
import { describeBackends } from './backends'

describeBackends('wiping a queue', ({ queue }) => {
  it('leaves queues alone whose names start with its own', async () => {
    const mail = queue('mail')
    const others = [queue('mail:high'), queue('mail:high:eu'), queue('mailbox')]
    for (const wipe of ['empty', 'drain', 'obliterate'] as const) {
      for (const q of [mail, ...others]) await q.add(wipe, { deduplication: { id: wipe }, delay: 60_000 })
      await mail[wipe]()
      expect((await mail.getJobCounts()).delayed).toBe(0)
    }
    for (const q of others) expect((await q.getJobs('delayed')).map(j => j.data).sort()).toEqual(['drain', 'empty', 'obliterate'])
  })

  it('takes special characters in a queue name literally', async () => {
    const odd = queue('a[bc]*')
    const other = queue('ab')
    await Promise.all([odd, other].map(q => q.add('x')))
    await odd.obliterate()
    expect((await odd.getJobCounts()).waiting).toBe(0)
    expect((await other.getJobCounts()).waiting).toBe(1)
  })

  it('leaves no key behind when obliterated', async () => {
    const q = queue('everything', { limiter: { max: 5, duration: 60_000 }, distributedLock: true })
    await q.scheduleCron({ jobId: 'daily', cronExpression: '@daily', data: 'x' })
    const failed = await q.add('x', { deduplication: { id: 'x' }, priority: 4 })
    await failed.log('line')
    await q.add('x', { dependsOn: failed.id })
    await q.getDeadLetterQueue().moveToDeadLetter(await q.add('x'), 'failed')
    await q.dispatchJob({ handle() {}, uniqueId: () => 'only' } as any)
    await q.getLock()!.acquire('resource', { duration: 60_000 })
    await q.pause()

    await q.obliterate()
    const { prefix } = q
    const reply = await q.redisClient.send('KEYS', [`${prefix}:everything:*`]) as string[]
    expect(reply).toEqual([])
  })
})
