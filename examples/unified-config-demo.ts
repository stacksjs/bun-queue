/* eslint-disable no-console */
import process from 'node:process'
import { getConfig, Queue, resetConfig, setConfig } from '../packages/bun-queue/src'

const driver = process.env.REDIS_URL ? 'redis' : 'memory'

async function main(): Promise<void> {
  console.log(`Running unified config demo (driver=${driver})`)

  await setConfig({
    driver,
    prefix: 'unified-demo',
    logLevel: 'silent',
    stalledJobCheckInterval: 0,
    metrics: { enabled: false },
    redis: process.env.REDIS_URL ? { url: process.env.REDIS_URL } : undefined,
  })

  const cfg = await getConfig()
  const queue = new Queue<{ message: string }>('demo', cfg)

  try {
    const job = await queue.add({ message: 'configured via setConfig()' })
    console.log('Added job:', job.id, 'with keyPrefix:', queue.keyPrefix)
  }
  finally {
    await queue.close()
    resetConfig()
  }
}

await main()
