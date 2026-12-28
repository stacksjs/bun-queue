import { expect, it } from 'bun:test'
import { Job } from '../src'
import { describeBackends, waitFor } from './backends'

const HOUR = 3_600_000

describeBackends('recurring schedules', ({ queue }) => {
  it('keeps running after the same schedule is registered again', async () => {
    const q = queue('cron-again')
    const cron = q.getCronScheduler()
    let runs = 0
    q.process(1, async () => { runs += 1 })

    for (let deploy = 0; deploy < 3; deploy++) {
      await cron.schedule({ jobId: 'tick', every: 30, data: { deploy } })
      const before = runs
      await waitFor(() => runs >= before + 2)
    }
    expect(await cron.listSchedules()).toHaveLength(1)
    await cron.unschedule('tick')
  })

  it('keeps the planned run and count on re-registration, but takes the new data', async () => {
    const q = queue('cron-keep')
    const cron = q.getCronScheduler()
    await cron.schedule({ jobId: 'hourly', every: HOUR, data: 'old' })
    const planned = await cron.getSchedule('hourly')
    await Bun.sleep(15)
    await cron.schedule({ jobId: 'hourly', every: HOUR, data: 'new', priority: 3 })

    expect(await cron.getSchedule('hourly')).toEqual(planned)
    const [job, ...others] = await q.getJobs('delayed')
    expect(others).toEqual([])
    expect(job.data).toBe('new')
    expect(job.opts.priority).toBe(3)

    await cron.schedule({ jobId: 'hourly', every: 2 * HOUR, data: 'new' })
    expect((await cron.getSchedule('hourly'))!.nextRunAt).toBeGreaterThan(planned!.nextRunAt!)
    expect(await q.getJobs('delayed')).toHaveLength(1)
  })

  it('leaves a run in progress alone when its schedule changes', async () => {
    const q = queue('cron-active')
    const cron = q.getCronScheduler()
    let finish = (): void => {}
    const held = new Promise<void>((resolve) => { finish = resolve })
    let running: Job<any> | undefined
    q.process(1, async (job) => {
      running ??= job
      await held
    })
    await q.add('x', { jobId: 'busy', repeat: { every: HOUR } })
    await waitFor(() => running)

    await cron.schedule({ jobId: 'busy', every: HOUR, data: 'x' })
    await cron.pauseSchedule('busy')
    await cron.unschedule('busy')
    finish()
    await waitFor(async () => await running!.getState() === 'completed')
    expect((await q.getJobCounts()).delayed).toBe(0)
  })

  it('survives drain() and restores a planned run that went missing', async () => {
    const q = queue('cron-restore')
    const cron = q.getCronScheduler()
    await cron.schedule({ jobId: 'hourly', every: HOUR, data: 'x' })
    const { lastJobId } = (await cron.getSchedule('hourly'))!

    await q.drain()
    expect((await q.getJobs('delayed')).map(j => j.id)).toEqual([lastJobId!])

    await q.removeJob(lastJobId!)
    await Promise.all([cron.reconcile(), cron.reconcile()])
    expect((await q.getJobs('delayed')).map(j => j.id)).toEqual([lastJobId!])
  })

  it('plans the run after one whose process died before planning it', async () => {
    const q = queue('cron-crash')
    const cron = q.getCronScheduler()
    await cron.schedule({ jobId: 'hourly', every: HOUR, data: 'x', allowOverlap: false })
    const first = (await cron.getSchedule('hourly'))!
    await cron.onRunStarted((await q.getJob(first.lastJobId!))!)
    await q.removeJob(first.lastJobId!)

    await cron.reconcile()
    const second = (await cron.getSchedule('hourly'))!
    expect(second.nextRunAt).toBe(first.nextRunAt! + HOUR)
    expect(second.count).toBe(1)
    expect((await q.getJobs('delayed')).map(j => j.id)).toEqual([second.lastJobId!])
  })

  it('overlaps runs only when allowed', async () => {
    for (const allowOverlap of [true, false]) {
      const q = queue(`cron-overlap-${allowOverlap}`)
      let running = 0
      let most = 0
      let runs = 0
      q.process(4, async () => {
        runs += 1
        running += 1
        most = Math.max(most, running)
        await Bun.sleep(80)
        running -= 1
      })
      await q.scheduleCron({ jobId: 'slow', every: 20, data: 'x', allowOverlap })
      await waitFor(() => runs >= 3)
      await q.unscheduleCron('slow')
      if (allowOverlap) expect(most).toBeGreaterThan(1)
      else expect(most).toBe(1)
    }
  })

  it('stops at its limit, its end date, or a failure when asked to', async () => {
    const q = queue('cron-stop')
    const cron = q.getCronScheduler()
    const runs: string[] = []
    q.process(1, async (job) => {
      runs.push(job.data)
      if (job.data === 'fails') throw new Error('failed')
    })
    await cron.schedule({ jobId: 'limited', every: 20, limit: 2, data: 'limited' })
    await cron.schedule({ jobId: 'ends', every: 20, endDate: new Date(Date.now() + 30), data: 'ends' })
    await cron.schedule({ jobId: 'fails', every: 20, stopOnFailure: true, attempts: 1, data: 'fails' })
    await waitFor(async () => (await cron.listSchedules()).length === 0)
    await Bun.sleep(60)
    expect(runs.sort()).toEqual(['ends', 'fails', 'limited', 'limited'])
  })

  it('treats add({ repeat }) as a schedule that honours its dates', async () => {
    const q = queue('cron-repeat')
    const cron = q.getCronScheduler()
    const yearly = await q.add('x', { jobId: 'yearly', repeat: { cron: '@yearly' } })
    expect(yearly.delay).toBeGreaterThan(0)
    expect((await q.getJobCounts()).waiting).toBe(0)
    expect((await cron.getSchedule(yearly.id))?.id).toBe('yearly')

    const start = Date.now() + HOUR
    await q.add('x', { jobId: 'later', repeat: { every: HOUR, startDate: new Date(start), endDate: new Date(start + 1) } })
    const later = (await cron.getSchedule('later'))!
    expect(later.nextRunAt).toBe(start)
    expect(later.endDate).toBe(start + 1)

    const now = await q.add('x', { repeat: { every: HOUR } })
    expect(now.delay).toBe(0)
    expect(await q.unscheduleCron(now.id)).toBe(true)
    expect(await q.getJob(now.id)).toBeNull()
  })

  it('rejects options a schedule cannot honour', async () => {
    const q = queue('cron-invalid')
    await expect(q.scheduleCron({ every: HOUR, data: 'x', timezone: 'Mars/Olympus' })).rejects.toThrow(/Invalid timezone/)
    await expect(q.add('x', { repeat: { cron: '@daily', tz: 'Mars/Olympus' } })).rejects.toThrow(/Invalid timezone/)
    await expect(q.add('x', { repeat: { every: HOUR }, dependsOn: 'other' })).rejects.toThrow(/dependsOn/)
    await expect(q.add('x', { repeat: { every: HOUR }, deduplication: { id: 'x' } })).rejects.toThrow(/deduplication/)
    expect(await q.getCronScheduler().listSchedules()).toEqual([])
  })

  it('counts the TTL of a run from when it is due', async () => {
    const q = queue('cron-ttl')
    await q.scheduleCron({ jobId: 'hourly', every: HOUR, ttl: 1000, data: 'x' })
    const [job] = await q.getJobs('delayed')
    const { nextRunAt } = (await q.getCronScheduler().getSchedule('hourly'))!
    expect(job.expiresAt).toBe(nextRunAt! + 1000)
  })

  it('continues repeatable jobs enqueued by an older bun-queue', async () => {
    const q = queue('cron-legacy')
    const cron = q.getCronScheduler()
    const old = new Job<any>(q, 'report:run:4')
    old.data = 'x'
    old.opts = { attempts: 2, repeat: { cron: '@hourly', limit: 5, count: 4 } }

    const nextId = await cron.scheduleNextOccurrence(old)
    const next = await q.getJob(nextId!)
    expect(next?.opts).toMatchObject({ attempts: 2, repeat: { key: 'report', count: 5 } })
    expect(await cron.scheduleNextOccurrence(next!)).toBeNull()
    expect(await cron.listSchedules()).toEqual([])
  })
})
