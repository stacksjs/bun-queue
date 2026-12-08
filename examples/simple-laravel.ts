/* eslint-disable no-console */
import process from 'node:process'
import {
  dispatchHandler,
  getQueueManager,
  MemoryStore,
  QueueWorker,
  registerHandler,
} from '../packages/bun-queue/src'

const driver = process.env.REDIS_URL ? 'redis' : 'memory'

registerHandler('send-welcome', async (email: string, name: string) => {
  console.log(`Sending welcome email to ${name} <${email}>`)
  return { delivered: true }
})

async function main(): Promise<void> {
  console.log(`Running simple named-handler dispatch example (driver=${driver})`)

  const store = new MemoryStore()
  const manager = getQueueManager({
    default: driver,
    connections: {
      memory: { driver: 'memory', memory: { store }, logLevel: 'silent', stalledJobCheckInterval: 0, metrics: { enabled: false } },
      redis: { driver: 'redis', redis: { url: process.env.REDIS_URL || 'redis://localhost:6379' }, logLevel: 'silent', stalledJobCheckInterval: 0 },
    },
  })

  const worker = new QueueWorker(manager, {
    connection: driver,
    queue: ['default'],
    stopWhenEmpty: true,
    sleep: 5,
  })

  try {
    await dispatchHandler('send-welcome', ['chris@stacksjs.org', 'Chris'])
    await worker.work()
  }
  finally {
    await worker.close()
    await manager.closeAll()
  }
}

await main()
