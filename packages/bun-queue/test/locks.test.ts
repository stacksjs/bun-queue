import { expect, it } from 'bun:test'
import { DistributedLock, LeaderElection, LockLostError } from '../src'
import { describeBackends, waitFor } from './backends'

describeBackends('locks', ({ queue }) => {
  it('give out rising fencing tokens, also after the last one expired', async () => {
    const q = queue('fence')
    const lock = q.getLock()!
    const tokens: number[] = []
    for (let i = 0; i < 6; i++) {
      const held = (await lock.acquireWithFence('stock', { autoExtend: false }))!
      expect(await lock.acquireWithFence('stock')).toBeNull()
      tokens.push(held.fencingToken)
      await lock.release('stock', held.token)
      if (i === 2) {
        await q.redisClient.send('DEL', [`${q.keyPrefix}:lock:stock:fence`])
        await Bun.sleep(5)
      }
    }
    expect(tokens).toEqual([...new Set(tokens)].sort((a, b) => a - b))
  })

  it('tell the holder when they are lost', async () => {
    const q = queue('lost')
    const lock = q.getLock()!
    const reason = await lock.withLock('door', async (signal) => {
      await q.redisClient.send('SET', [`${q.keyPrefix}:lock:door`, 'someone else'])
      await waitFor(() => signal.aborted)
      return signal.reason
    }, { duration: 60 })
    expect(reason).toBeInstanceOf(LockLostError)
    // Not ours to release
    expect(await lock.isLocked('door')).toBe(true)
  })

  it('survive a failed extension, but not failing until they run out', async () => {
    const q = queue('flaky')
    let failing = false
    const client = new Proxy(q.redisClient, {
      get(target, key) {
        const value = Reflect.get(target, key, target)
        if (typeof value !== 'function') return value
        return (...args: unknown[]) => failing ? Promise.reject(new Error('down')) : value.apply(target, args)
      },
    })
    const lock = new DistributedLock(client, `${q.keyPrefix}:lock`)
    let lost = 0
    const token = await lock.acquire('x', { duration: 300, onLockLost: () => void lost++ })
    failing = true
    await Bun.sleep(150)
    failing = false
    await Bun.sleep(300)
    expect(lost).toBe(0)
    expect(await lock.isLocked('x')).toBe(true)
    failing = true
    await waitFor(() => lost === 1)
    failing = false
    await lock.release('x', token!)
  })

  it('keep a leader in place when Redis cannot be read for a moment', async () => {
    const q = queue('leader')
    let failing = false
    const client = new Proxy(q.redisClient, {
      get(target, key) {
        const value = Reflect.get(target, key, target)
        if (typeof value !== 'function') return value
        return (...args: unknown[]) => failing ? Promise.reject(new Error('down')) : value.apply(target, args)
      },
    })
    let lost = 0
    await using election = new LeaderElection(client, {
      keyPrefix: `${q.keyPrefix}:leader`,
      heartbeatInterval: 50,
      leaderTimeout: 600,
      onLeadershipLost: () => void lost++,
    })
    await election.start()
    expect(election.isCurrentLeader()).toBe(true)
    failing = true
    await Bun.sleep(200)
    failing = false
    expect(election.isCurrentLeader()).toBe(true)
    expect(lost).toBe(0)
    expect(election.getCurrentTerm()).toBe(1)
  })
})
