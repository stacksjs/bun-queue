import type { JobOptions, WorkerOptions } from '../src'
import { describe, expect, it } from 'bun:test'
import { JobBase, MemoryStore, QueueManager, QueueWorker } from '../src'

class Flaky extends JobBase {
  async handle(): Promise<void> {
    throw new Error('not today')
  }
}

/** Run a job that always fails until it did for good. */
async function fail(worker: WorkerOptions, job: Flaky = new Flaky(), defaultJobOptions: JobOptions = {}): Promise<{ tries: number, ms: number }> {
  const manager = new QueueManager({
    default: 'main',
    connections: { main: { driver: 'memory', memory: { store: new MemoryStore() }, logLevel: 'silent', defaultJobOptions } },
  })
  const queue = manager.queue('default')
  const { id } = await queue.dispatchJob(job)
  const start = performance.now()
  await using _worker = { [Symbol.asyncDispose]: () => manager.close() }
  const runner = new QueueWorker(manager, { ...worker, memory: 0 })
  const running = runner.work()
  while (!(await queue.getJob(id))!.finishedOn) await Bun.sleep(5)
  await runner.stop(0, { wait: true })
  await running
  return { tries: (await queue.getJob(id))!.attemptsMade, ms: performance.now() - start }
}

describe('attempts and the time between them', () => {
  it('are those of the worker for a job without any', async () => {
    expect((await fail({ maxTries: 1 })).tries).toBe(1)
    const { tries, ms } = await fail({ maxTries: 4, delay: 20 })
    expect(tries).toBe(4)
    expect(ms).toBeWithin(60, 900)
  })

  it('are three with a growing delay by default', async () => {
    const { tries, ms } = await fail({})
    expect(tries).toBe(3)
    expect(ms).toBeGreaterThan(2900)
  })

  it('are those of the job or its queue if they have any', async () => {
    expect((await fail({ maxTries: 5, delay: 1 }, new Flaky().withTries(2))).tries).toBe(2)
    expect((await fail({ maxTries: 5, delay: 5000 }, new Flaky(), { attempts: 2, backoff: { type: 'fixed', delay: 1 } })).tries).toBe(2)
  })
})
