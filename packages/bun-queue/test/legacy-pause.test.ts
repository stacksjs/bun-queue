import type { QueueConfig } from '../src'
import { afterEach, describe, expect, it } from 'bun:test'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStore, Queue } from '../src'

/**
 * bun-queue 0.1.10 and older kept the queue's pause flag as a string under
 * `paused`. That key now lists individually paused jobs, so a flag left by an
 * upgrade let the queue run and failed its counts with WRONGTYPE.
 */

const backends: Array<[name: string, connect: () => QueueConfig]> = [
  ['memory', () => ({ driver: 'memory', memory: { store: new MemoryStore() } })],
  ['database', () => {
    const file = join(tmpdir(), `bun-queue-legacy-pause-${crypto.randomUUID()}.sqlite`)
    cleanups.push(() => {
      for (const suffix of ['', '-wal', '-shm'])
        rmSync(file + suffix, { force: true })
    })
    return { driver: 'database', database: { path: file } }
  }],
]
if (process.env.REDIS_URL)
  backends.push(['redis', () => ({ redis: { url: process.env.REDIS_URL } })])

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse())
    await cleanup()
})

for (const [backend, connect] of backends) {
  describe(`a pause flag left by bun-queue 0.1.10 (${backend})`, () => {
    /** Two queues on the same data: one leaves state behind, the next starts on it. */
    function restartable() {
      const name = `legacy-pause-${crypto.randomUUID()}`
      const config: QueueConfig = { ...connect(), logLevel: 'silent', stalledJobCheckInterval: 0 }
      return () => {
        const queue = new Queue<{ n: number }>(name, config)
        cleanups.push(() => queue.close())
        return queue
      }
    }

    async function leaveFlag(queue: Queue<{ n: number }>) {
      await queue.redisClient.set(queue.getKey('paused'), '1')
    }

    it('keeps the queue paused, from the first poll of a worker started at once', async () => {
      const start = restartable()
      const before = start()
      await before.add({ n: 1 })
      await leaveFlag(before)

      const after = start()
      const ran: number[] = []
      after.process(1, async job => ran.push(job.data.n))

      await Bun.sleep(250)
      expect(ran).toEqual([])
      expect(await after.isPaused()).toBe(true)

      await after.resume()
      for (let i = 0; i < 100 && ran.length === 0; i++)
        await Bun.sleep(10)
      expect(ran).toEqual([1])
    })

    it('answers the first question asked of the queue', async () => {
      const start = restartable()
      const before = start()
      const { id } = await before.add({ n: 1 })
      await leaveFlag(before)

      expect(await start().isPaused()).toBe(true)
      await before.redisClient.del(before.getKey('meta:paused'))
      await leaveFlag(before)
      expect(await start().getJobCounts()).toMatchObject({ waiting: 1, paused: 0 })
      await leaveFlag(before)
      expect(await start().getJobs('paused')).toEqual([])
      await leaveFlag(before)
      expect(await (await start().getJob(id))?.getState()).toBe('waiting')
    })

    it('leaves individually paused jobs, and an unpaused queue, as they were', async () => {
      const start = restartable()
      const before = start()
      const { id } = await before.add({ n: 1 })
      await before.add({ n: 2 })
      expect(await before.bulkPause([id])).toBe(1)

      const after = start()
      expect(await after.isPaused()).toBe(false)
      expect(await after.getJobCounts()).toMatchObject({ waiting: 1, paused: 1 })
    })
  })
}
