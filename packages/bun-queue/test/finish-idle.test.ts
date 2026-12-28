import type { Job } from '../src'
import { expect, it } from 'bun:test'
import { describeBackends } from './backends'

describeBackends('finishing a job that is not running', ({ queue }) => {
  const settle: Record<string, (job: Job<any>) => Promise<boolean>> = {
    completed: job => job.moveToCompleted('ok'),
    failed: job => job.moveToFailed(new Error('broken')),
  }

  for (const [state, finish] of Object.entries(settle)) {
    it(`leaves only the ${state} state`, async () => {
      const q = queue(`idle-${state}`)
      const parent = await q.add({}, { delay: 60_000 })
      const paused = await q.add({})
      await q.bulkPause([paused.id])
      const jobs = [
        await q.add({}),
        await q.add({}, { priority: 3 }),
        await q.add({}, { delay: 60_000 }),
        await q.add({}, { delay: 60_000, priority: 3 }),
        await q.add({}, { dependsOn: [parent.id] }),
        paused,
      ]
      for (const job of jobs) expect(await finish(job)).toBe(true)

      const counts = await q.getJobCounts()
      expect(counts[state as 'completed']).toBe(jobs.length)
      expect(counts.waiting + counts.paused).toBe(0)
      expect(counts.delayed).toBe(1) // the parent
      for (const job of jobs) expect(await job.getState()).toBe(state as 'completed')
    })
  }

  it('moves a finished job instead of listing it twice', async () => {
    const q = queue('idle-refinish')
    const job = await q.add({})
    await job.moveToFailed(new Error('broken'))
    await job.moveToCompleted('fixed by hand')
    await job.moveToCompleted('again')
    const counts = await q.getJobCounts()
    expect([counts.failed, counts.completed]).toEqual([0, 1])
  })
})
