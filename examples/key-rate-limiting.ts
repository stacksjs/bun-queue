/* eslint-disable no-console */
import process from 'node:process'
import { MemoryStore, Queue } from '../packages/bun-queue/src'

const driver = process.env.REDIS_URL ? 'redis' : 'memory'

async function main(): Promise<void> {
  console.log(`Running per-key rate limiting example (driver=${driver})`)

  const store = new MemoryStore()
  const apiQueue = new Queue<{ tenantId: string, endpoint: string }>('api-calls', {
    driver,
    memory: driver === 'memory' ? { store } : undefined,
    redis: process.env.REDIS_URL ? { url: process.env.REDIS_URL } : undefined,
    logLevel: 'silent',
    stalledJobCheckInterval: 0,
    metrics: { enabled: false },
    limiter: {
      max: 2,
      duration: 1000,
      keyPrefix: (data: { tenantId: string }) => `tenant:${data.tenantId}`,
    },
  })

  try {
    const j1 = await apiQueue.add({ tenantId: 'acme', endpoint: '/sync' })
    const j2 = await apiQueue.add({ tenantId: 'acme', endpoint: '/sync' })
    const j3 = await apiQueue.add({ tenantId: 'acme', endpoint: '/sync' })

    console.log('Enqueued jobs:', [j1.id, j2.id, j3.id])
    const counts = await apiQueue.getJobCounts()
    console.log('Counts (excess rate-limited jobs are delayed):', counts)
  }
  finally {
    await apiQueue.close()
  }
}

await main()
