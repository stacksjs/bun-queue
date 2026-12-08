/* eslint-disable no-console */
import process from 'node:process'
import { MemoryStore, PriorityQueue } from '../packages/bun-queue/src'

const driver = process.env.REDIS_URL ? 'redis' : 'memory'

async function main(): Promise<void> {
  console.log(`Running priority queue example (driver=${driver})`)

  const store = new MemoryStore()
  const pq = new PriorityQueue<{ label: string }>('support-tickets', { levels: 10, defaultLevel: 5 }, {
    driver,
    memory: driver === 'memory' ? { store } : undefined,
    redis: process.env.REDIS_URL ? { url: process.env.REDIS_URL } : undefined,
    logLevel: 'silent',
    stalledJobCheckInterval: 0,
    metrics: { enabled: false },
  })

  try {
    await pq.add({ label: 'low-priority-digest' }, { priority: 1 })
    await pq.add({ label: 'normal-ticket' }, { priority: 5 })
    await pq.add({ label: 'critical-outage-alert' }, { priority: 9 })

    const order: string[] = []
    await new Promise<void>((resolve) => {
      pq.process(1, async (job) => {
        order.push(job.data.label)
        if (order.length === 3) resolve()
      })
    })

    console.log('Execution order (highest priority first):', order)
  }
  finally {
    await pq.close()
  }
}

await main()
