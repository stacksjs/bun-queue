/* eslint-disable no-console */
import process from 'node:process'
import { MemoryStore, QueueManager } from '../packages/bun-queue/src'

const driver = process.env.REDIS_URL ? 'redis' : 'memory'

async function main(): Promise<void> {
  console.log(`Running QueueManager multi-connection example (driver=${driver})`)

  const store = new MemoryStore()
  const manager = new QueueManager({
    default: driver,
    connections: {
      memory: { driver: 'memory', memory: { store }, logLevel: 'silent', stalledJobCheckInterval: 0, metrics: { enabled: false } },
      redis: { driver: 'redis', redis: { url: process.env.REDIS_URL || 'redis://localhost:6379' }, logLevel: 'silent', stalledJobCheckInterval: 0 },
      database: { driver: 'database', database: { path: ':memory:' }, logLevel: 'silent', stalledJobCheckInterval: 0, metrics: { enabled: false } },
    },
  })

  try {
    const defaultQueue = manager.connection(driver).queue('notifications')
    const dbQueue = manager.connection('database').queue('audit-log')

    const job1 = await defaultQueue.add({ channel: 'email', userId: 101 })
    const job2 = await dbQueue.add({ event: 'user.login', userId: 101 })

    console.log('Enqueued on default connection:', job1.id)
    console.log('Enqueued on SQLite database connection:', job2.id)
    console.log('Configured connections:', manager.getConnections())
  }
  finally {
    await manager.closeAll()
  }
}

await main()
