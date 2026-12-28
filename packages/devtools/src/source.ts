import type { QueueConfig, QueueListing } from '@stacksjs/bun-queue'
import type { RedisConfig } from './types'
import { listQueues, Queue, RemoteQueueEvents } from '@stacksjs/bun-queue'
import { RedisClient } from 'bun'

const REFRESH_INTERVAL_MS = 5000

/** Settings for a queue that is only looked at: its workers do the maintenance. */
const VIEWER_OPTIONS: QueueConfig = {
  logLevel: 'silent',
  stalledJobCheckInterval: 0,
  cleanup: { enabled: false },
  metrics: { enabled: true },
}

/** Where a dashboard gets its queues from when they were not passed to it. */
export interface QueueSource {
  /** The current queues; new ones are added to this array. */
  queues: Queue<any>[]
  /** What to follow for live updates, one entry per queue. */
  feeds: Array<{ name: string, events: Queue<any>['events'] }>
  close: () => Promise<void>
}

export function buildRedisUrl(redis: RedisConfig = {}): string {
  const url = new URL(redis.url ?? `redis://${redis.host ?? '127.0.0.1'}:${redis.port ?? 6379}`)
  if (redis.password !== undefined) url.password = encodeURIComponent(redis.password)
  if (redis.db !== undefined) url.pathname = `/${redis.db}`
  return url.href
}

/**
 * Show the queues stored in Redis, whichever processes use them. Without a list of names
 * these are all queues under the prefix, including the ones created later on.
 * Rejects when Redis cannot be reached.
 */
export async function openRedisSource(redis: RedisConfig): Promise<QueueSource> {
  const url = buildRedisUrl(redis)
  const prefix = redis.prefix ?? 'queue'
  const probe = new RedisClient(url, { autoReconnect: false, connectionTimeout: 5000 })
  try {
    await probe.connect()
    await probe.ping()
  }
  catch (err) {
    throw new Error(`Cannot connect to Redis at ${new URL(url).host}: ${err instanceof Error ? err.message : err}`)
  }
  finally {
    probe.close()
  }

  const client = new RedisClient(url)
  const queues: Queue<any>[] = []
  const feeds: Array<{ name: string, events: RemoteQueueEvents }> = []
  const registered = new Set<string>()

  const add = ({ name, clusterHashTags }: QueueListing): void => {
    if (queues.some(queue => queue.name === name)) return
    const options: QueueConfig = { driver: 'redis', redis: { url }, prefix, clusterHashTags, logLevel: 'silent' }
    queues.push(new Queue(name, { ...VIEWER_OPTIONS, ...options, redis: { client } }))
    feeds.push({ name, events: new RemoteQueueEvents(name, options) })
  }

  const remove = async (name: string): Promise<void> => {
    const index = queues.findIndex(queue => queue.name === name)
    if (index === -1) return
    const [queue] = queues.splice(index, 1)
    const [feed] = feeds.splice(index, 1)
    feed.events.close()
    await queue.close()
  }

  const refresh = async (scan: boolean): Promise<void> => {
    const listed = await listQueues(client, { prefix, scan })
    if (redis.queues?.length) {
      for (const name of redis.queues) add(listed.find(queue => queue.name === name) ?? { name, clusterHashTags: false })
      return
    }
    for (const queue of listed) {
      registered.add(queue.name)
      add(queue)
    }
    if (scan) return
    // An obliterated queue leaves the list; one that never was on it belongs to an older version
    for (const name of [...registered]) {
      if (listed.some(queue => queue.name === name)) continue
      registered.delete(name)
      await remove(name)
    }
  }

  await refresh(true)
  registered.clear()
  let refreshing = false
  const timer = redis.queues?.length
    ? null
    : setInterval(() => {
        if (refreshing) return
        refreshing = true
        refresh(false)
          .catch(err => console.error('[bun-queue/devtools] Could not look for new queues:', err))
          .finally(() => { refreshing = false })
      }, REFRESH_INTERVAL_MS)
  timer?.unref()

  return {
    queues,
    feeds,
    async close() {
      if (timer) clearInterval(timer)
      for (const feed of feeds) feed.events.close()
      await Promise.all(queues.map(queue => queue.close()))
      client.close()
    },
  }
}
