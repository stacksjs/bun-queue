/* eslint-disable no-console */
import { Queue } from '../packages/bun-queue/src'

interface PaymentPayload {
  orderId: string
  amount: number
  shouldFail?: boolean
}

async function run(): Promise<void> {
  const driver = process.env.REDIS_URL ? 'redis' : 'memory'

  const paymentQueue = new Queue<PaymentPayload>('payments-dlq-example', {
    driver,
    defaultJobOptions: {
      attempts: 2,
      backoff: { type: 'fixed', delay: 50 },
    },
    defaultDeadLetterOptions: {
      enabled: true,
      maxRetries: 2,
      queueSuffix: '-dlq',
      removeFromOriginalQueue: true,
    },
  })

  paymentQueue.events.on('jobMovedToDeadLetter', (jobId, dlqName, reason) => {
    console.log(`[DLQ] Job ${jobId} moved to ${dlqName}: ${reason}`)
  })

  let failOnce = true
  paymentQueue.process(2, async (job) => {
    if (job.data.shouldFail && failOnce) {
      throw new Error(`Payment gateway timeout for order ${job.data.orderId}`)
    }
    return { charged: true, orderId: job.data.orderId, amount: job.data.amount }
  })

  await paymentQueue.add({ orderId: 'ORD-100', amount: 4999, shouldFail: false })
  const failingJob = await paymentQueue.add({ orderId: 'ORD-101', amount: 9999, shouldFail: true })

  // Wait for attempts to exhaust and move the failed job to the dead letter queue
  await Bun.sleep(400)

  const dlqJobs = await paymentQueue.getDeadLetterJobs()
  console.log(`Jobs currently in DLQ: ${dlqJobs.length}`)

  if (dlqJobs.length > 0) {
    // Fix the transient condition and republish from DLQ
    failOnce = false
    const republished = await paymentQueue.republishDeadLetterJob(failingJob.id, { resetRetries: true })
    console.log(`Republished job ${republished?.id} back to ${paymentQueue.name}`)

    await Bun.sleep(200)
    const counts = await paymentQueue.getJobCounts()
    console.log('Final queue counts:', counts)
  }

  await paymentQueue.empty()
  await paymentQueue.close()
}

if (import.meta.main) {
  await run()
}
