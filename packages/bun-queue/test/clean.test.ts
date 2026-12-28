import { expect, it } from 'bun:test'
import { describeBackends } from './backends'

describeBackends('queue.clean', ({ queue }) => {
  it('removes finished jobs older than the grace period', async () => {
    const q = queue('clean-finished')
    const jobs = []
    for (let i = 0; i < 120; i++) jobs.push(await q.add({ i }))
    for (const job of jobs) await job.moveToCompleted('ok')
    // Someone else deleted this job's data, so only its id is left
    await q.redisClient.send('DEL', [q.getJobKey(jobs[5].id)])

    expect(await q.clean(60_000)).toEqual([jobs[5].id])
    expect((await q.clean(0)).length).toBe(119)
    expect((await q.getJobCounts()).completed).toBe(0)
  })

  it('cleans waiting jobs of every priority and nothing else', async () => {
    const q = queue('clean-waiting')
    await q.add({})
    await q.add({}, { priority: 5 })
    const delayed = await q.add({}, { delay: 60_000 })
    expect((await q.clean(0, 'waiting')).length).toBe(2)
    expect((await q.getJobCounts()).delayed).toBe(1)
    expect(await q.clean(0, 'delayed')).toEqual([delayed.id])
  })

  it('keeps a schedule alive when its upcoming run is cleaned', async () => {
    const q = queue('clean-cron')
    await q.scheduleCron({ cronExpression: '0 0 1 1 *', data: {} })
    await q.clean(0, 'delayed')
    expect((await q.getJobCounts()).delayed).toBe(1)
  })

  it('rejects an invalid grace period', async () => {
    await expect(queue('clean-invalid').clean(-1)).rejects.toThrow('graceMs')
  })
})
