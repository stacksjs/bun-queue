/* eslint-disable no-console */
import process from 'node:process'
import { MemoryStore, Queue } from '../packages/bun-queue/src'

const driver = process.env.REDIS_URL ? 'redis' : 'memory'

async function main(): Promise<void> {
  console.log(`Running advanced queue example (driver=${driver})`)

  const store = new MemoryStore()
  const queue = new Queue<{ task: string, shouldFailOnce?: boolean }>('advanced-demo', {
    driver,
    memory: driver === 'memory' ? { store } : undefined,
    redis: process.env.REDIS_URL ? { url: process.env.REDIS_URL } : undefined,
    logLevel: 'silent',
    stalledJobCheckInterval: 0,
    metrics: { enabled: true, collectInterval: 60_000 },
    defaultJobOptions: {
      attempts: 3,
      backoff: { type: 'exponential', delay: 20, jitter: 0.2 },
    },
  })

  try {
    let attemptsSeen = 0
    queue.process(2, async (job, signal) => {
      if (signal?.aborted) throw new Error('Job aborted')
      await job.log(`Running task: ${job.data.task}`)

      if (job.data.shouldFailOnce && attemptsSeen === 0) {
        attemptsSeen++
        throw new Error('Transient upstream timeout')
      }

      return { task: job.data.task, status: 'ok' }
    })

    const extract = await queue.add({ task: 'extract' }, { jobId: 'etl-extract' })
    const transform = await queue.add({ task: 'transform', shouldFailOnce: true }, { jobId: 'etl-transform', dependsOn: extract.id })
    const load = await queue.add({ task: 'load' }, { jobId: 'etl-load', dependsOn: transform.id })

    const finalResult = await load.waitUntilFinished(5000)
    console.log('Pipeline finished:', finalResult)

    const metrics = await queue.getMetrics()
    console.log('Metrics summary:', {
      processedRate: metrics?.processedRate ?? 0,
      avgProcessingMs: metrics?.processingTime.avg ?? 0,
      count: metrics?.processingTime.count ?? 0,
    })
  }
  finally {
    await queue.close()
  }
}

await main()
