import { expect, it } from 'bun:test'
import { describeBackends, waitFor } from './backends'

describeBackends('dead letters', ({ queue }) => {
  it('arrive after the last attempt, whichever limit comes first', async () => {
    for (const [attempts, maxRetries, tries] of [[3, 5, 3], [5, 2, 2], [2, undefined, 2]]) {
      const q = queue(`limits-${attempts}-${maxRetries}`, { defaultDeadLetterOptions: { enabled: true, maxRetries } })
      let ran = 0
      q.process(1, async () => {
        ran++
        throw new Error('no luck')
      })
      await q.add('x', { attempts, backoff: { type: 'fixed', delay: 1 } })
      await waitFor(async () => (await q.getDeadLetterQueue().getJobs()).length === 1)
      expect(ran).toBe(tries!)
      expect((await q.getJobCounts()).waiting).toBe(0)
    }
  })
})
