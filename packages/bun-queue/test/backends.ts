import type { QueueConfig } from '../src'
import { afterAll, describe } from 'bun:test'
import { Database } from 'bun:sqlite'
import process from 'node:process'
import { MemoryStore, Queue } from '../src'

export interface Backend {
  name: string
  /** Connection settings; every queue of one backend shares the same storage. */
  config: QueueConfig
  /** Create a queue under this suite's own prefix, closed when the suite ends. */
  queue: <T = any>(name: string, options?: QueueConfig) => Queue<T>
}

/**
 * Run a suite against the memory and SQLite drivers, and against Redis when `REDIS_URL` is set.
 */
export function describeBackends(title: string, suite: (backend: Backend) => void): void {
  const connections: Array<[string, () => QueueConfig]> = [
    ['memory', () => ({ driver: 'memory', memory: { store: new MemoryStore() } })],
    ['sqlite', () => ({ driver: 'database', database: { db: new Database(':memory:') } })],
  ]
  if (process.env.REDIS_URL)
    connections.push(['redis', () => ({ driver: 'redis', redis: { url: process.env.REDIS_URL } })])

  for (const [name, connect] of connections) {
    describe(`${title} (${name})`, () => {
      const config: QueueConfig = {
        ...connect(),
        prefix: `t_${crypto.randomUUID().slice(0, 8)}`,
        logLevel: 'silent',
        metrics: { enabled: false },
      }
      const queues: Queue<any>[] = []
      afterAll(async () => {
        await Promise.all(queues.map(q => q.close({ timeout: 100 })))
      })
      suite({
        name,
        config,
        queue: (queueName, options) => {
          const queue = new Queue<any>(queueName, { ...config, ...options })
          queues.push(queue)
          return queue
        },
      })
    })
  }
}

export async function waitFor(check: () => unknown | Promise<unknown>, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Condition not met within ${timeoutMs}ms`)
    await Bun.sleep(10)
  }
}
