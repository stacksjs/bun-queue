/* eslint-disable no-console */
import process from 'node:process'
import {
  dispatchChain,
  getQueueManager,
  JobBase,
  MemoryStore,
  QueueWorker,
  registerJob,
  WithoutOverlappingMiddleware,
} from '../packages/bun-queue/src'

const driver = process.env.REDIS_URL ? 'redis' : 'memory'

class ValidateOrderJob extends JobBase<[], string> {
  orderId: string
  constructor(orderId = '') {
    super()
    this.orderId = orderId
  }

  async handle(): Promise<string> {
    console.log(`1. Validated order ${this.orderId}`)
    return `validated:${this.orderId}`
  }
}

class ChargeOrderJob extends JobBase<[], string> {
  orderId: string
  override middleware = [new WithoutOverlappingMiddleware('billing', 30)]

  constructor(orderId = '') {
    super()
    this.orderId = orderId
  }

  async handle(): Promise<string> {
    console.log(`2. Charged order ${this.orderId}`)
    return `charged:${this.orderId}`
  }
}

class SendReceiptJob extends JobBase<[], string> {
  orderId: string
  constructor(orderId = '') {
    super()
    this.orderId = orderId
  }

  async handle(): Promise<string> {
    console.log(`3. Sent receipt for ${this.orderId}`)
    return `receipt:${this.orderId}`
  }
}

registerJob(ValidateOrderJob, 'ValidateOrderJob')
registerJob(ChargeOrderJob, 'ChargeOrderJob')
registerJob(SendReceiptJob, 'SendReceiptJob')

async function main(): Promise<void> {
  console.log(`Running Laravel-like job chain example (driver=${driver})`)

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
    await dispatchChain([
      new ValidateOrderJob('ORD-42'),
      new ChargeOrderJob('ORD-42'),
      new SendReceiptJob('ORD-42'),
    ])
    await worker.work()
    console.log('Chain completed successfully!')
  }
  finally {
    await worker.close()
    await manager.closeAll()
  }
}

await main()
