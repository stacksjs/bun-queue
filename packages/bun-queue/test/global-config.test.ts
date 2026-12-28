import type { Job } from '../src'
import { afterEach, describe, expect, it } from 'bun:test'
import { FlowProducer, getQueueManager, MemoryRedisClient, MemoryStore, Queue, QueueManager, RedisFailedJobProvider, resetConfig, resolveRedisUrl, setConfig, setQueueManager, WorkerManager } from '../src'
import { hasExternalClient } from '../src/utils'
import { waitFor } from './backends'

afterEach(() => void resetConfig())

function local(): { driver: 'memory', memory: { store: MemoryStore }, logLevel: 'silent', stalledJobCheckInterval: 0 } {
  return { driver: 'memory', memory: { store: new MemoryStore() }, logLevel: 'silent', stalledJobCheckInterval: 0 }
}

describe('global configuration', () => {
  it('gives every queue its server, unless the queue names its own', () => {
    setConfig({ redis: { url: 'redis://global:1' } })
    expect(resolveRedisUrl()).toBe('redis://global:1')
    expect(resolveRedisUrl({ prefix: 'app' })).toBe('redis://global:1')
    expect(resolveRedisUrl({ driver: 'redis' })).toBe('redis://global:1')
    expect(resolveRedisUrl({ driver: 'valkey' })).toBe('redis://global:1')
    expect(resolveRedisUrl({ redis: { url: 'redis://own:2' } })).toBe('redis://own:2')

    setConfig({ dragonfly: { url: 'redis://fly:3' } })
    expect(resolveRedisUrl({ prefix: 'app' })).toBe('redis://fly:3')
    expect(resolveRedisUrl({ driver: 'redis' })).toBe('redis://global:1')
    expect(resolveRedisUrl({ redis: { url: 'redis://own:2' } })).toBe('redis://own:2')
  })

  it('shares a configured client only with queues that use that server', () => {
    const client = new MemoryRedisClient(new MemoryStore()) as any
    setConfig({ redis: { client } })
    expect(hasExternalClient({ prefix: 'app' })).toBe(true)
    expect(hasExternalClient({ driver: 'memory' })).toBe(false)
    expect(hasExternalClient({ redis: { url: 'redis://own:2' } })).toBe(false)
  })

  it('gives every queue its limits, hooks and dead letters', async () => {
    const seen: string[] = []
    setConfig({
      ...local(),
      maxQueueSize: 1,
      overflowPolicy: 'dropOldest',
      limiter: { max: 1, duration: 60_000 },
      defaultDeadLetterOptions: { enabled: true, queueSuffix: '-dead' },
      hooks: { onBeforeProcess: ({ job }: { job: Job }) => void seen.push(`global ${job.data}`), onError: () => void seen.push('error') },
      distributedLock: false,
    })
    await using q = new Queue('q', { prefix: 'app', hooks: { onBeforeProcess: ({ job }: { job: Job }) => void seen.push(`own ${job.data}`) } })
    expect(q.getLock()).toBeNull()
    await q.add('old', { attempts: 1 })
    await q.add('new', { attempts: 1 })
    expect((await q.getJobs('waiting')).map(job => job.data)).toEqual(['new'])
    q.process(1, async () => {
      throw new Error('no luck')
    })
    await waitFor(async () => (await q.getDeadLetterQueue().getJobs()).length === 1)
    expect(q.getDeadLetterQueue().name).toBe('q-dead')
    expect(seen).toEqual(['own new', 'error'])
    expect((await q.isRateLimited()).limited).toBe(true)

    await using unlimited = new Queue('q2', { maxQueueSize: 0 })
    await unlimited.add('a')
    await unlimited.add('b')
    expect((await unlimited.getJobCounts()).waiting).toBe(2)
  })

  it('reaches the queues of a manager and of a flow', async () => {
    setConfig({ ...local(), maxQueueSize: 1 })
    await using manager = new QueueManager()
    const q = manager.queue('managed')
    await q.add('a')
    await expect(q.add('b')).rejects.toThrow()
    await using flows = new FlowProducer()
    await flows.add({ queueName: 'flow', data: 1 })
    await expect(flows.add({ queueName: 'flow', data: 2 })).rejects.toThrow()
  })
})

describe('connections', () => {
  it('stay open when a provider that borrowed the client closes', async () => {
    let closed = 0
    const client = new MemoryRedisClient(new MemoryStore()) as any
    const close = client.close.bind(client)
    client.close = () => {
      closed++
      close()
    }
    new RedisFailedJobProvider('failed', { redis: { client } }).close()
    new RedisFailedJobProvider('failed', client).close()
    expect(closed).toBe(0)
  })

  it('stay open for one worker when another starts', async () => {
    const previous = getQueueManager()
    const config = { default: 'main', connections: { main: local() } }
    const workers = new WorkerManager(config)
    const first = await workers.startWorker('first', { queue: 'a', sleep: 5, memory: 0 })
    await workers.startWorker('second', { queue: 'b', sleep: 5, memory: 0 })
    const other = new WorkerManager({ default: 'main', connections: { main: local() } })
    await other.startWorker('third', { queue: 'c', sleep: 5, memory: 0 })
    // The application's own manager is left alone
    expect(getQueueManager()).toBe(previous)
    await Bun.sleep(30)
    expect(first.getStats().isRunning).toBe(true)
    await other.terminate()
    expect(workers.getRunningWorkersCount()).toBe(2)
    await workers.terminate()
    expect(workers.getWorkerNames()).toEqual([])
    setQueueManager(previous)
  })
})
