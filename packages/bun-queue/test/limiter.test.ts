import type { Queue, QueueConfig } from '../src'
import { expect, it } from 'bun:test'
import { RateLimiter } from '../src'
import { describeBackends, waitFor } from './backends'

interface Start { data: any, at: number }

/** Process everything and return when each job started. */
async function run(q: Queue<any>, count: number): Promise<Start[]> {
  const starts: Start[] = []
  q.process(10, async (job) => {
    starts.push({ data: job.data, at: job.processedOn! })
  })
  await waitFor(() => starts.length >= count)
  return starts
}

/** The most starts within any window of `duration` ms. */
function busiest(starts: Start[], duration: number): number {
  const times = starts.map(start => start.at).sort((a, b) => a - b)
  return Math.max(...times.map(from => times.filter(at => at >= from && at < from + duration).length))
}

describeBackends('limiter', ({ queue }) => {
  const limited = (name: string, limiter: QueueConfig['limiter']): Queue<any> => queue(name, { limiter })

  it('spreads a burst over as many windows as it takes, by priority', async () => {
    const q = limited('burst', { max: 5, duration: 150 })
    for (let i = 0; i < 19; i++) await q.add(i)
    await q.add('urgent', { priority: 1 })
    const starts = await run(q, 20)
    expect(starts.map(start => start.data)).toEqual(['urgent', ...Array.from({ length: 19 }, (_, i) => i)])
    expect(busiest(starts, 150)).toBe(5)
    expect(starts.at(-1)!.at - starts[0].at).toBeLessThan(1500)
  })

  it('gives every key a limit of its own', async () => {
    const q = limited('keys', { max: 2, duration: 150, keyPrefix: 'user.id' })
    for (let i = 0; i < 8; i++) await q.add({ user: { id: 0 }, i })
    await q.add({ user: { id: 1 } })
    const starts = await run(q, 9)
    const [zero, one] = [0, 1].map(id => starts.filter(start => start.data.user.id === id))
    expect(busiest(zero, 150)).toBe(2)
    expect(one[0].at - starts[0].at).toBeLessThan(100)
    expect(zero.at(-1)!.at - zero[0].at).toBeLessThan(1500)
    // Reported and stored alike
    const completed = await q.getJobs('completed')
    expect(completed.map(job => job.processedOn!).sort()).toEqual(starts.map(start => start.at).sort())
    // Waiting for its turn is not an attempt
    expect(completed.map(job => job.attemptsMade)).toEqual(Array.from({ length: 9 }, () => 0))
  })

  it('holds after a pause that outlasts the planned starts', async () => {
    const q = limited('paused', { max: 1, duration: 100, keyPrefix: () => 'all' })
    const starts: Start[] = []
    q.process(5, async job => void starts.push({ data: job.data, at: job.processedOn! }))
    for (let i = 0; i < 4; i++) await q.add(i)
    await waitFor(() => starts.length === 1)
    await q.pause()
    await Bun.sleep(350)
    await q.resume()
    await waitFor(() => starts.length === 4)
    expect(busiest(starts, 100)).toBe(1)
  })

  it('reports the limit without using it up', async () => {
    const q = limited('peek', { max: 1, duration: 10_000, keyPrefix: 'user' })
    const other = new RateLimiter(q, q.limiter!.options)
    expect((await other.check({ user: 'a' })).limited).toBe(false)
    for (let i = 0; i < 3; i++) expect(await q.isRateLimited(undefined, { user: 'a' })).toEqual({ limited: false, resetIn: 0 })
    await q.add({ user: 'a' })
    await run(q, 1)
    const { limited: isLimited, resetIn } = await q.isRateLimited('a')
    expect(isLimited).toBe(true)
    expect(resetIn).toBeGreaterThan(8000)
    expect((await q.isRateLimited('b')).limited).toBe(false)
  })
})
