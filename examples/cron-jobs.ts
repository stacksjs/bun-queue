/* eslint-disable no-console */
import process from 'node:process'
import { CronScheduler, MemoryStore, Queue } from '../packages/bun-queue/src'

const driver = process.env.REDIS_URL ? 'redis' : 'memory'

async function main(): Promise<void> {
  console.log(`Running cron jobs example (driver=${driver})`)

  const store = new MemoryStore()
  const queue = new Queue<{ task: string }>('scheduled-tasks', {
    driver,
    memory: driver === 'memory' ? { store } : undefined,
    redis: process.env.REDIS_URL ? { url: process.env.REDIS_URL } : undefined,
    logLevel: 'silent',
    stalledJobCheckInterval: 0,
    metrics: { enabled: false },
  })

  try {
    const scheduler = new CronScheduler(queue)

    const dailyId = await scheduler.schedule({
      cronExpression: '@daily',
      timezone: 'UTC',
      data: { task: 'nightly-database-backup' },
      jobId: 'backup-daily',
    })

    const weekdayId = await scheduler.schedule({
      cronExpression: '0 9 * * MON-FRI',
      timezone: 'America/New_York',
      data: { task: 'morning-standup-digest' },
      jobId: 'standup-weekday',
    })

    const schedules = await scheduler.listSchedules()
    console.log('Active schedules:', schedules.map(s => ({ id: s.id, cron: s.cronExpression, tz: s.timezone })))

    await scheduler.pauseSchedule(weekdayId)
    console.log('Paused weekday schedule:', (await scheduler.getSchedule(weekdayId))?.paused)
    await scheduler.resumeSchedule(weekdayId)

    await scheduler.unschedule(dailyId)
    await scheduler.unschedule(weekdayId)
    console.log('Schedules cleaned up cleanly')
  }
  finally {
    await queue.close()
  }
}

await main()
