/* eslint-disable no-console */
import process from 'node:process'
import { BatchProcessor, MemoryStore, Queue, QueueGroup } from '../packages/bun-queue/src'

const driver = process.env.REDIS_URL ? 'redis' : 'memory'

async function main(): Promise<void> {
  console.log(`Running advanced features (batches + groups) example (driver=${driver})`)

  const store = new MemoryStore()
  const queue = new Queue<{ item: string }>('reports', {
    driver,
    memory: driver === 'memory' ? { store } : undefined,
    redis: process.env.REDIS_URL ? { url: process.env.REDIS_URL } : undefined,
    logLevel: 'silent',
    stalledJobCheckInterval: 0,
    metrics: { enabled: false },
  })

  try {
    // 1. Atomic BatchProcessor
    const batchProcessor = new BatchProcessor(queue)
    const batch = await batchProcessor.createBatch([
      { item: 'invoice-1' },
      { item: 'invoice-2' },
      { item: 'invoice-3' },
    ], { batchSize: 10 })

    const processed = await batchProcessor.processBatch(batch.id, async (jobs) => {
      return jobs.map(j => `processed:${j.data.item}`)
    })
    console.log('Batch results:', processed)

    // 2. QueueGroup coordination
    const group = new QueueGroup('queue', queue.redisClient)
    await group.addQueue(queue, { name: 'billing', maxConcurrency: 2 })
    console.log('Registered group "billing":', await group.getGroup('billing'))
    await group.closeGroup('billing')
  }
  finally {
    await queue.close()
  }
}

await main()
