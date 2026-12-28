import { expect, it } from 'bun:test'
import process from 'node:process'
import { MemoryStore, QueueManager, QueueWorker } from '../src'

const manager = (): QueueManager => new QueueManager({
  default: 'main',
  connections: { main: { driver: 'memory', memory: { store: new MemoryStore() }, logLevel: 'silent' } },
})

it('a worker in a large process runs all jobs', async () => {
  // More than the 128 MB that used to be the default limit
  const ballast = Buffer.alloc(160 * 1024 * 1024, 1)
  expect(process.memoryUsage().rss).toBeGreaterThan(ballast.length)
  const main = manager()
  for (let i = 0; i < 3; i++) await main.connection().queue('q').add({ i })
  const worker = new QueueWorker(main, { queue: 'q', stopWhenEmpty: true })
  await worker.work()
  expect((await main.connection().queue('q').getJobCounts()).waiting).toBe(0)
  expect(worker.getExitCode()).toBe(0)
  await main.close()
})

it('a worker above its memory limit stops after a job', async () => {
  const main = manager()
  for (let i = 0; i < 3; i++) await main.connection().queue('q').add({ i })
  const worker = new QueueWorker(main, { queue: 'q', stopWhenEmpty: true, memory: 1 })
  let exceeded = 0
  worker.on('memoryExceeded', () => (exceeded += 1))
  await worker.work()
  expect((await main.connection().queue('q').getJobCounts()).waiting).toBe(2)
  expect(worker.getExitCode()).toBe(12)
  expect(exceeded).toBe(1)
  await main.close()
})
