/* eslint-disable no-console */
import process from 'node:process'
import { Queue } from '../packages/bun-queue/src'

const driver = process.env.REDIS_URL ? 'redis' : 'memory'

async function main(): Promise<void> {
  console.log(`Running basic queue example (driver=${driver})`)

  const emailQueue = new Queue<{ to: string, subject: string, body: string }>('emails', {
    driver,
    redis: process.env.REDIS_URL ? { url: process.env.REDIS_URL } : undefined,
    logLevel: 'silent',
    stalledJobCheckInterval: 0,
    metrics: { enabled: false },
  })

  try {
    let completed = 0
    const total = 3

    const done = new Promise<void>((resolve) => {
      emailQueue.events.on('jobCompleted', (jobId, result) => {
        console.log(`Completed job ${jobId}:`, result)
        completed++
        if (completed === total) resolve()
      })
    })

    emailQueue.process(2, async (job) => {
      await job.updateProgress(50)
      await Bun.sleep(10)
      await job.updateProgress(100)
      return { sentTo: job.data.to, deliveredAt: new Date().toISOString() }
    })

    await emailQueue.addBulk([
      { data: { to: 'alice@example.com', subject: 'Welcome', body: 'Hello Alice!' } },
      { data: { to: 'bob@example.com', subject: 'Receipt', body: 'Thanks Bob!' } },
      { data: { to: 'carol@example.com', subject: 'Alert', body: 'New login detected' } },
    ])

    await done
    const counts = await emailQueue.getJobCounts()
    console.log('Final counts:', counts)
  }
  finally {
    await emailQueue.close()
  }
}

await main()
