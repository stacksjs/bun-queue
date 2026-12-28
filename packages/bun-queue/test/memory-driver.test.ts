import { describe, expect, it } from 'bun:test'
import { MemoryRedisClient, MemoryStore } from '../src'

describe('sorted sets of the memory driver', () => {
  it('stay in order through any changes', async () => {
    const client = new MemoryRedisClient(new MemoryStore())
    const model = new Map<string, number>()
    const random = (below: number): number => Math.floor(Math.random() * below)
    const inOrder = (): string[] => [...model]
      .sort(([a, x], [b, y]) => x - y || (a < b ? -1 : 1))
      .map(([member]) => member)

    for (let step = 0; step < 3000; step++) {
      const member = `m${random(60)}`
      const score = random(20)
      const [low, high] = [random(20), random(20)]
      const action = random(20)
      if (action < 12) {
        const added = await client.send('ZADD', ['z', String(score), member])
        expect(added).toBe(model.has(member) ? 0 : 1)
        model.set(member, score)
      }
      else if (action < 17) {
        expect(await client.send('ZREM', ['z', member])).toBe(model.delete(member) ? 1 : 0)
      }
      else if (action === 17) {
        const due = inOrder().filter(m => model.get(m)! >= low && model.get(m)! <= low + 1)
        expect(await client.send('ZREMRANGEBYSCORE', ['z', String(low), String(low + 1)])).toBe(due.length)
        for (const m of due) model.delete(m)
      }
      else {
        const within = inOrder().filter(m => model.get(m)! > low && model.get(m)! <= high)
        expect(await client.send('ZRANGEBYSCORE', ['z', `(${low}`, String(high)])).toEqual(within)
        expect(await client.send('ZRANGEBYSCORE', ['z', `(${low}`, String(high), 'LIMIT', '1', '3'])).toEqual(within.slice(1, 4))
        expect(await client.send('ZCOUNT', ['z', `(${low}`, String(high)])).toBe(within.length)
        expect(await client.send('ZRANGE', ['z', '0', '-1'])).toEqual(inOrder())
      }
    }
  })
})
