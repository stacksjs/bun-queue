import { expect, it } from 'bun:test'
import { QueueGroup } from '../src'
import { describeBackends, waitFor } from './backends'

describeBackends('QueueGroup', ({ queue }) => {
  it('lets its queues take turns within one limit', async () => {
    const [a, b] = [queue('a'), queue('b')]
    await using group = new QueueGroup('turns', a.redisClient)
    for (const q of [a, b]) {
      await group.addQueue(q, { name: 'both', maxConcurrency: 1 })
      for (let n = 0; n < 4; n++) await q.add({ n })
    }
    const seen: string[] = []
    let running = 0
    let most = 0
    await group.processGroup('both', async (_job, name) => {
      most = Math.max(most, ++running)
      seen.push(name)
      await Bun.sleep(2)
      running -= 1
    })
    await waitFor(() => seen.length === 8)
    expect(most).toBe(1)
    for (let i = 0; i < 8; i += 2) expect(new Set(seen.slice(i, i + 2)).size).toBe(2)
  })

  it('stops taking jobs from a removed queue, and takes them from one added later', async () => {
    const [a, b] = [queue('stay'), queue('go')]
    await using group = new QueueGroup('members', a.redisClient)
    await group.addQueue(a, { name: 'g' })
    await group.addQueue(b, { name: 'g' })
    const seen: string[] = []
    await group.processGroup('g', async (_job, name) => {
      seen.push(name)
    })
    await group.removeQueue(b.name, 'g')
    await b.add({})
    await a.add({})
    await waitFor(() => seen.length === 1)
    await Bun.sleep(150)
    expect(seen).toEqual([a.name])
    expect((await b.getJobCounts()).waiting).toBe(1)

    await group.addQueue(b, { name: 'g' })
    await waitFor(() => seen.length === 2)
    expect(seen).toEqual([a.name, b.name])
  })

  it('hardly polls while idle', async () => {
    const queues = ['i1', 'i2', 'i3'].map(name => queue(name))
    await using group = new QueueGroup('idle', queues[0].redisClient)
    let claims = 0
    for (const q of queues) {
      await group.addQueue(q, { name: 'g', maxConcurrency: 5 })
      const ready = q.ensureReady.bind(q)
      q.ensureReady = async () => {
        claims += 1
        return ready()
      }
    }
    await group.processGroup('g', async () => {})
    await Bun.sleep(300)
    claims = 0
    await Bun.sleep(500)
    // Once per queue every 100 ms at most
    expect(claims).toBeLessThanOrEqual(21)
  })
})
