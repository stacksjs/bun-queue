/* eslint-disable no-console */
import process from 'node:process'
import {
  Bus,
  getQueueManager,
  JobBase,
  LoggingMiddleware,
  MemoryStore,
  QueueWorker,
  registerJob,
  SkipIfBatchCancelledMiddleware,
} from '../packages/bun-queue/src'

const driver = process.env.REDIS_URL ? 'redis' : 'memory'

class ImportRowJob extends JobBase<[], string> {
  row: number
  override middleware = [
    new SkipIfBatchCancelledMiddleware(),
    new LoggingMiddleware(),
  ]

  constructor(row = 0) {
    super()
    this.row = row
  }

  async handle(): Promise<string> {
    return `imported-row-${this.row}`
  }
}

registerJob(ImportRowJob, 'ImportRowJob')

async function main(): Promise<void> {
  console.log(`Running Bus.batch() example (driver=${driver})`)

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
    concurrency: 2,
    stopWhenEmpty: true,
    sleep: 5,
  })

  try {
    const batch = await Bus.batch('csv-import')
      .add(new ImportRowJob(1))
      .add(new ImportRowJob(2))
      .add(new ImportRowJob(3))
      .onConnection(driver)
      .onSuccess((b) => { console.log(`Batch ${b.name} succeeded (${b.totalJobs} jobs)`) })
      .onFinally((b) => { console.log(`Batch ${b.id} finalized`) })
      .dispatch()

    console.log('Dispatched batch:', batch.id)
    await worker.work()
  }
  finally {
    await worker.close()
    await manager.closeAll()
  }
}

await main()
