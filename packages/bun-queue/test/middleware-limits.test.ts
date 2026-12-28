import { expect, it } from 'bun:test'
import { JobBase, middleware } from '../src'
import { describeBackends, waitFor } from './backends'

describeBackends('limits in middleware', ({ queue }) => {
  const ran: string[] = []
  class Limited extends JobBase {
    override middleware = [middleware.rateLimit('limited', 1, 1)]
    async handle(): Promise<void> {}
  }
  class Alone extends JobBase {
    override middleware = [middleware.withoutOverlapping('one').releaseAfter(0.05)]
    async handle(): Promise<void> {
      ran.push('start')
      await Bun.sleep(30)
      ran.push('end')
    }
  }

  it('make jobs wait without using up their attempts', async () => {
    const q = queue('limited')
    q.processJobs(3)
    const jobs = await Promise.all([q.dispatchJob(new Limited()), q.dispatchJob(new Limited())])
    await waitFor(async () => (await q.getJobCounts()).completed === 2)
    for (const { id } of jobs) expect((await q.getJob(id))!.attemptsMade).toBe(0)

    for (let i = 0; i < 3; i++) await q.dispatchJob(new Alone())
    await waitFor(async () => (await q.getJobCounts()).completed === 5)
    expect(ran).toEqual(['start', 'end', 'start', 'end', 'start', 'end'])
  })
})
