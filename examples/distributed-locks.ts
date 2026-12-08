/* eslint-disable no-console */
import process from 'node:process'
import { DistributedLock, MemoryStore, Queue } from '../packages/bun-queue/src'

const driver = process.env.REDIS_URL ? 'redis' : 'memory'

async function main(): Promise<void> {
  console.log(`Running distributed locks example (driver=${driver})`)

  const store = new MemoryStore()
  const queue = new Queue('locks-demo', {
    driver,
    memory: driver === 'memory' ? { store } : undefined,
    redis: process.env.REDIS_URL ? { url: process.env.REDIS_URL } : undefined,
    logLevel: 'silent',
    stalledJobCheckInterval: 0,
    metrics: { enabled: false },
  })

  try {
    const lock = new DistributedLock(queue.redisClient, 'demo:lock')

    const token = await lock.acquire('inventory:sku-123', { duration: 5000 })
    console.log('Acquired lock token:', token ? 'yes' : 'no')

    // Second acquisition while locked fails fast
    const second = await lock.acquire('inventory:sku-123', { duration: 5000, retries: 0 })
    console.log('Contested acquire succeeded:', second !== null)

    if (token) {
      await lock.release('inventory:sku-123', token)
      console.log('Lock released cleanly')
    }

    // Convenience helper with automatic release
    const value = await lock.withLock('inventory:sku-123', async () => {
      return 'updated-stock-safely'
    }, { duration: 5000 })
    console.log('withLock result:', value)
  }
  finally {
    await queue.close()
  }
}

await main()
