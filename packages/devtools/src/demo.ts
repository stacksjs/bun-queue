import type { QueueSource } from './source'
import { BatchProcessor, MemoryStore, Queue, QueueGroup } from '@stacksjs/bun-queue'

/** What each demo queue works on, how long a job takes at most, and how often it fails. */
const DEMO_QUEUES = [
  { name: 'emails', data: () => ({ to: `user${randomInt(500)}@example.com`, template: 'welcome' }), ms: 800, failures: 0.05 },
  { name: 'images', data: () => ({ file: `photo-${randomInt(9000)}.jpg`, width: 1200 }), ms: 4000, failures: 0.1 },
  { name: 'webhooks', data: () => ({ url: 'https://example.com/hook', event: 'order.created' }), ms: 1500, failures: 0.3 },
  { name: 'reports', data: () => ({ report: 'sales', month: randomInt(12) + 1 }), ms: 6000, failures: 0.02 },
]

function randomInt(below: number): number {
  return Math.floor(Math.random() * below)
}

/**
 * Real queues in memory whose workers have made-up work to do, for trying out the dashboard
 * without Redis. Every page and action works on them.
 */
export async function openDemoSource(): Promise<QueueSource> {
  const store = new MemoryStore()
  const queues = DEMO_QUEUES.map(({ name }) => new Queue<any>(name, {
    driver: 'memory',
    memory: { store },
    prefix: 'demo',
    logLevel: 'silent',
    metrics: { enabled: true, collectInterval: 5000 },
    defaultJobOptions: { attempts: 2, removeOnComplete: 500, removeOnFail: 100, deadLetter: { enabled: true } },
  }))
  const [emails, images, webhooks, reports] = queues

  const extract = await reports.add({ step: 'extract' })
  const transform = await reports.add({ step: 'transform' }, { dependsOn: extract.id })
  await reports.add({ step: 'load' }, { dependsOn: transform.id })
  await reports.scheduleCron({ cronExpression: '0 6 * * 1', data: { report: 'weekly' } })
  await emails.add({ to: 'later@example.com', template: 'reminder' }, { delay: 3_600_000 })
  await new BatchProcessor(images).createBatch(Array.from({ length: 5 }, (_, i) => ({ file: `album-${i}.jpg` })))

  const group = new QueueGroup<any>('demo', emails.redisClient)
  await group.addQueue(emails, { name: 'notifications' })
  await group.addQueue(webhooks, { name: 'notifications' })

  DEMO_QUEUES.forEach(({ ms, failures }, i) => {
    queues[i].process(2, async (job) => {
      await Bun.sleep(randomInt(ms))
      await job.updateProgress(50)
      await Bun.sleep(randomInt(ms))
      if (Math.random() < failures) throw new Error('The remote server did not answer')
      return { ok: true }
    })
  })

  const produce = async (): Promise<void> => {
    const i = randomInt(DEMO_QUEUES.length)
    await queues[i].add(DEMO_QUEUES[i].data(), Math.random() < 0.2 ? { priority: 1 + randomInt(9) } : undefined)
  }
  for (let i = 0; i < 30; i++) await produce()
  const timer = setInterval(() => { void produce() }, 1000)
  timer.unref()

  return {
    queues,
    feeds: queues,
    async close() {
      clearInterval(timer)
      await Promise.all(queues.map(queue => queue.close({ timeout: 0 })))
    },
  }
}
