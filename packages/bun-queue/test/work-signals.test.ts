import type { AddressInfo, Socket } from 'node:net'
import type { QueueConfig } from '../src'
import { RedisClient } from 'bun'
import { afterAll, describe, expect, it } from 'bun:test'
import { connect, createServer } from 'node:net'
import process from 'node:process'
import { Queue, QueueManager, QueueWorker } from '../src'
import { waitFor } from './backends'

const url = process.env.REDIS_URL

describe.skipIf(!url)('workers waiting for jobs from other processes', () => {
  const prefix = `t_${crypto.randomUUID().slice(0, 8)}`
  const queues: Queue<any>[] = []
  /** Every queue has a connection of its own, as if it were in another process. */
  function queue(name: string, options: QueueConfig = {}): Queue<any> {
    const created = new Queue<any>(name, { driver: 'redis', redis: { url }, prefix, logLevel: 'silent', metrics: { enabled: false }, ...options })
    queues.push(created)
    return created
  }
  afterAll(async () => {
    await Promise.all(queues.map(q => q.close({ timeout: 100 })))
  })

  /** A worker that is idle and listens, and the times at which it ran jobs. */
  async function idleWorker(name: string, options?: QueueConfig): Promise<{ there: Queue<any>, ran: number[] }> {
    const there = queue(name, options)
    const ran: number[] = []
    there.process(1, async () => {
      ran.push(Date.now())
    })
    await waitFor(() => there.noticesWork)
    await Bun.sleep(50)
    return { there, ran }
  }

  /** How many scripts `q` runs within `ms`. */
  async function countClaims(q: Queue<any>, ms: number): Promise<number> {
    let claims = 0
    const send = q.redisClient.send.bind(q.redisClient)
    q.redisClient.send = async (command: string, args: string[]) => {
      if (command.startsWith('EVAL')) claims += 1
      return send(command, args)
    }
    await Bun.sleep(ms)
    q.redisClient.send = send
    return claims
  }

  it('looks for jobs about once a second while idle', async () => {
    const { there } = await idleWorker('idle', { stalledJobCheckInterval: 0 })
    expect(await countClaims(there, 1500)).toBeLessThanOrEqual(3)
  })

  it('runs new, prioritized, resumed and retried jobs at once', async () => {
    const { ran } = await idleWorker('now')
    const here = queue('now')
    const expectSoon = async (act: () => Promise<unknown>): Promise<void> => {
      const before = ran.length
      await act()
      const start = Date.now()
      await waitFor(() => ran.length > before)
      expect(ran.at(-1)! - start).toBeLessThan(400)
      await Bun.sleep(30)
    }
    await expectSoon(() => here.add({}))
    await expectSoon(() => here.add({}, { priority: 5 }))
    await expectSoon(() => here.add({}, { lifo: true }))
    await here.pause()
    await here.add({})
    await Bun.sleep(50)
    await expectSoon(() => here.resume())
  })

  it('runs delayed jobs on time, also when an earlier one is added later', async () => {
    const { ran } = await idleWorker('due')
    const here = queue('due')
    const start = Date.now()
    await here.add({}, { delay: 600 })
    await here.add({}, { delay: 200 })
    await waitFor(() => ran.length === 2)
    expect(ran[0] - start).toBeWithin(195, 400)
    expect(ran[1] - start).toBeWithin(595, 800)
  })

  it('goes on when the rate limit allows it', async () => {
    const { ran } = await idleWorker('limited', { limiter: { max: 1, duration: 300 } })
    const here = queue('limited')
    await here.add({})
    await here.add({})
    await waitFor(() => ran.length === 2)
    expect(ran[1] - ran[0]).toBeWithin(290, 600)
  })

  it('listens again after its connection was lost', async () => {
    const { hostname, port } = new URL(url!)
    const subscribers = new Set<Socket>()
    const proxy = createServer((client) => {
      const server = connect(Number(port) || 6379, hostname)
      client.on('data', (sent) => { if (sent.includes('SUBSCRIBE')) subscribers.add(client) })
      for (const [socket, other] of [[client, server], [server, client]]) {
        socket.pipe(other)
        socket.on('error', () => {})
        socket.on('close', () => other.destroy())
      }
    })
    await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve))
    const proxied = new URL(url!)
    proxied.host = `127.0.0.1:${(proxy.address() as AddressInfo).port}`
    const { there, ran } = await idleWorker('lost', { redis: { url: proxied.href } })

    const lost = [...subscribers]
    expect(lost).not.toBeEmpty()
    subscribers.clear()
    for (const socket of lost) socket.destroy()
    await waitFor(() => subscribers.size > 0 && there.noticesWork)
    await queue('lost').add({})
    const start = Date.now()
    await waitFor(() => ran.length === 1)
    expect(ran[0] - start).toBeLessThan(400)
    await there.close()
    proxy.close()
  })

  it('polls when it may not listen', async () => {
    const admin = new RedisClient(url!)
    const user = `u_${crypto.randomUUID().slice(0, 8)}`
    await admin.send('ACL', ['SETUSER', user, 'on', '>pw', '~*', '+@all', 'resetchannels'])
    try {
      const restricted = new URL(url!)
      restricted.username = user
      restricted.password = 'pw'
      const there = queue('mute', { redis: { url: restricted.href } })
      let runs = 0
      there.process(1, async () => {
        runs += 1
      })
      await there.add({})
      await waitFor(() => runs === 1)
      expect(there.noticesWork).toBe(false)
      await queue('mute').add({})
      await waitFor(() => runs === 2)
      await there.close()
    }
    finally {
      await admin.send('ACL', ['DELUSER', user])
      admin.close()
    }
  })

  it('wakes a QueueWorker with a long sleep', async () => {
    const manager = new QueueManager({
      default: 'main',
      connections: { main: { driver: 'redis', redis: { url }, prefix, logLevel: 'silent' } },
    })
    const worker = new QueueWorker(manager, { queue: 'a,b', sleep: 20_000, memory: 0, logLevel: 'silent' })
    const work = worker.work()
    const target = manager.connection().queue('b')
    await waitFor(() => target.noticesWork)
    await Bun.sleep(50)
    const start = Date.now()
    await queue('b').add({})
    await waitFor(async () => (await target.getJobCounts()).waiting === 0)
    expect(Date.now() - start).toBeLessThan(1000)
    await worker.stop(0, { wait: true })
    await work
    await waitFor(() => !target.noticesWork)
    await manager.close()
  })
})
