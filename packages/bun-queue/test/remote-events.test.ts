import { afterAll, describe, expect, it } from 'bun:test'
import process from 'node:process'
import { MemoryStore, Queue, RemoteQueueEvents } from '../src'
import { waitFor } from './backends'

it('refuses drivers that cannot reach other processes', () => {
  expect(() => new RemoteQueueEvents('emails', { driver: 'memory' })).toThrow('memory driver')
})

it('keeps the events of a memory queue in the process', async () => {
  const queue = new Queue('local', { driver: 'memory', memory: { store: new MemoryStore() }, logLevel: 'silent' })
  expect(queue.events.publisher).toBeNull()
  await queue.close()
})

describe.if(Boolean(process.env.REDIS_URL))('remote events', () => {
  const config = {
    driver: 'redis',
    redis: { url: process.env.REDIS_URL },
    prefix: `t_${crypto.randomUUID().slice(0, 8)}`,
    logLevel: 'silent',
  } as const
  const closing: Array<{ close: () => unknown }> = []
  afterAll(async () => {
    await Promise.all(closing.map(item => item.close()))
  })

  function open(name: string, options = {}): { queue: Queue<any>, remote: RemoteQueueEvents } {
    const queue = new Queue<any>(name, { ...config, ...options })
    const remote = new RemoteQueueEvents(name, { ...config, ...options })
    closing.push(queue, remote)
    return { queue, remote }
  }

  it('delivers the life of a job to another connection', async () => {
    const { queue, remote } = open('life')
    const seen: unknown[][] = []
    for (const event of ['jobAdded', 'jobActive', 'jobProgress', 'jobCompleted', 'jobFailed'] as const) {
      remote.on(event, (...args: unknown[]) => { seen.push([event, ...args]) })
    }
    await remote.ready
    queue.process(1, async (job) => {
      if (job.data.fail) throw new Error('broken')
      await job.updateProgress(50)
      return { large: 'result' }
    })
    const good = await queue.add({})
    await waitFor(() => seen.some(([event]) => event === 'jobCompleted'))
    const bad = await queue.add({ fail: true }, { attempts: 1 })
    await waitFor(() => seen.some(([event]) => event === 'jobFailed'))

    expect(seen.filter(([, id]) => id === good.id).map(([event, , ...rest]) => [event, ...rest])).toEqual([
      ['jobAdded', expect.any(String)],
      ['jobActive'],
      ['jobProgress', 50],
      ['jobCompleted'],
    ])
    const [, id, error] = seen.find(([event]) => event === 'jobFailed')!
    expect(id).toBe(bad.id)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toBe('broken')
  })

  it('keeps delivering, once each, after the connection drops', async () => {
    const queue = new Queue<any>('reconnect', { ...config, clusterHashTags: true })
    closing.push(queue)
    const command = (...args: string[]): Promise<any> => queue.redisClient.send(args[0], args.slice(1))
    const subscriberIds = async (): Promise<string[]> =>
      [...(await command('CLIENT', 'LIST', 'TYPE', 'pubsub') as string).matchAll(/^id=(\d+)/gm)].map(match => match[1])
    const subscribed = async (): Promise<boolean> =>
      Number((await command('PUBSUB', 'NUMSUB', `${queue.keyPrefix}:events`))[1]) === 1

    const others = await subscriberIds()
    const remote = new RemoteQueueEvents('reconnect', { ...config, clusterHashTags: true })
    closing.push(remote)
    const added: string[] = []
    remote.on('jobAdded', (id) => { added.push(id) })
    await remote.ready

    for (let i = 0; i < 2; i++) {
      const [mine] = (await subscriberIds()).filter(id => !others.includes(id))
      await command('CLIENT', 'KILL', 'ID', mine)
      await waitFor(async () => !(await subscriberIds()).includes(mine) && await subscribed())
    }

    const job = await queue.add({})
    await waitFor(() => added.length > 0)
    await Bun.sleep(30)
    expect(added).toEqual([job.id])
  })

  it('stays silent when publishing is turned off', async () => {
    const { queue, remote } = open('quiet', { publishEvents: false })
    const seen: string[] = []
    remote.on('jobAdded', (id) => { seen.push(id) })
    await remote.ready
    await queue.add({})
    await Bun.sleep(50)
    expect(seen).toEqual([])
  })
})
