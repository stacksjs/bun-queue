import { afterEach, describe, expect, it } from 'bun:test'
import { DistributedLock, MemoryRedisClient, MemoryStore, PriorityQueue } from '../src'

const openPriorityQueues: PriorityQueue<any>[] = []

afterEach(async () => {
  for (const pq of openPriorityQueues.splice(0)) {
    await pq.close().catch(() => {})
  }
})

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return
    await Bun.sleep(15)
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`)
}

describe('PriorityQueue', () => {
  it('processes higher numeric priorities strictly before lower priorities', async () => {
    const pq = new PriorityQueue<{ label: string }>(
      `prio-${crypto.randomUUID().slice(0, 8)}`,
      { levels: 10, defaultLevel: 0 },
      {
        driver: 'memory',
        memory: { store: new MemoryStore() },
        logLevel: 'silent',
        stalledJobCheckInterval: 0,
        metrics: { enabled: false },
      },
    )
    openPriorityQueues.push(pq)

    await pq.add({ label: 'low-0' }, { priority: 0 })
    await pq.add({ label: 'mid-5' }, { priority: 5 })
    await pq.add({ label: 'urgent-9' }, { priority: 9 })
    await pq.add({ label: 'low-1' }, { priority: 1 })
    await pq.add({ label: 'urgent-9b' }, { priority: 9 })

    const order: string[] = []
    pq.process(1, async (job) => {
      order.push(job.data.label)
      return job.data.label
    })

    await waitFor(() => order.length === 5)
    expect(order).toEqual(['urgent-9', 'urgent-9b', 'mid-5', 'low-1', 'low-0'])
  })

  it('supports atomic updateJobPriority, removeJob from priority buckets, and accurate pagination', async () => {
    const pq = new PriorityQueue<{ label: string }>(
      `prio-ops-${crypto.randomUUID().slice(0, 8)}`,
      { levels: 5, defaultLevel: 1 },
      {
        driver: 'memory',
        memory: { store: new MemoryStore() },
        logLevel: 'silent',
        stalledJobCheckInterval: 0,
        metrics: { enabled: false },
      },
    )
    openPriorityQueues.push(pq)

    const jLow = await pq.add({ label: 'promoted' }, { priority: 0 })
    const jMid = await pq.add({ label: 'mid' }, { priority: 2 })
    const jRemoved = await pq.add({ label: 'removed' }, { priority: 4 })

    expect(await pq.updateJobPriority(jLow.id, 4)).toBe(true)
    await pq.removeJob(jRemoved.id)

    const page0 = await pq.getJobs('waiting', 0, 0)
    expect(page0.length).toBe(1)
    expect(page0[0].id).toBe(jLow.id)

    const counts = await pq.getJobCounts()
    expect(counts.waiting).toBe(2)
    expect(await pq.getJob(jRemoved.id)).toBeNull()
    expect(await pq.getJob(jMid.id)).not.toBeNull()
  })
})

describe('DistributedLock', () => {
  it('prevents non-owners from releasing or extending another holder lock and leaks zero timers', async () => {
    const client = new MemoryRedisClient(new MemoryStore()) as any
    const lock = new DistributedLock(client, 'test-lock')

    const beforeTimers = DistributedLock.activeTimerCount()
    const tokenA = await lock.acquire('resource-1', { duration: 150, autoExtend: true })
    expect(tokenA).not.toBeNull()
    expect(DistributedLock.activeTimerCount()).toBe(beforeTimers + 1)

    // Wrong token cannot release or extend
    expect(await lock.release('resource-1', 'wrong-token')).toBe(false)
    expect(await lock.extend('resource-1', 'wrong-token', 5000)).toBe(false)
    expect(await lock.isLocked('resource-1')).toBe(true)

    // Owner can extend and release; release clears auto-extend timer immediately
    expect(await lock.extend('resource-1', tokenA!, 500)).toBe(true)
    expect(await lock.release('resource-1', tokenA!)).toBe(true)
    expect(await lock.isLocked('resource-1')).toBe(false)
    expect(DistributedLock.activeTimerCount()).toBe(beforeTimers)
  })

  it('issues monotonic fencing tokens and releases lock even when withLock fn throws', async () => {
    const client = new MemoryRedisClient(new MemoryStore()) as any
    const lock = new DistributedLock(client, 'fence-lock')

    const r1 = await lock.acquireWithFence('res', { duration: 1000, autoExtend: false })
    expect(r1?.fencingToken).toBe(1)
    await lock.release('res', r1!.token)

    const r2 = await lock.acquireWithFence('res', { duration: 1000, autoExtend: false })
    expect(r2?.fencingToken).toBe(2)
    await lock.release('res', r2!.token)

    await expect(lock.withLock('err-res', async () => {
      throw new Error('boom')
    }, { autoExtend: false })).rejects.toThrow('boom')
    expect(await lock.isLocked('err-res')).toBe(false)
  })
})
