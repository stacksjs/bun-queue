import type { RedisClient } from 'bun'
import type { QueueConfig } from './types'
import { config as globalConfig } from './config'
import { escapeGlob } from './drivers/glob'
import { normalizeHash, scanKeys } from './utils'

export interface QueueListing {
  name: string
  /** Whether the queue keeps its keys in one Redis Cluster slot, see `QueueConfig.clusterHashTags`. */
  clusterHashTags: boolean
}

function registryKey(prefix: string): string {
  return `${prefix}:queues`
}

/** Make a queue known to `listQueues()`. */
export async function registerQueue(client: RedisClient, prefix: string, name: string, keyPrefix: string): Promise<void> {
  await client.send('HSET', [registryKey(prefix), name, keyPrefix])
}

export async function unregisterQueue(client: RedisClient, prefix: string, name: string): Promise<void> {
  await client.send('HDEL', [registryKey(prefix), name])
}

/** A key that every queue with this kind of content has exactly one of. */
const QUEUE_KEY = /^(.+?):(?:waiting|prioritized|delayed|active|completed|failed|paused|dependency-wait|batches|cron:schedules|dlq:[^:]+:list)$/

/**
 * List the queues stored under a prefix, by name.
 *
 * Queues register themselves when they are first used. `scan` also finds those last used
 * by bun-queue 0.1.12 and older, but has to read every key under the prefix.
 */
export async function listQueues(
  client: RedisClient,
  options: Pick<QueueConfig, 'prefix'> & { scan?: boolean } = {},
): Promise<QueueListing[]> {
  const prefix = options.prefix ?? globalConfig.prefix ?? 'queue'
  const start = `${prefix}:`
  const found = new Map<string, QueueListing>()
  const add = (tagged: string): void => {
    const clusterHashTags = tagged.startsWith('{') && tagged.endsWith('}')
    const name = clusterHashTags ? tagged.slice(1, -1) : tagged
    found.set(name, { name, clusterHashTags })
  }

  if (options.scan) {
    for (const key of await scanKeys(client, `${escapeGlob(start)}*`)) {
      const name = QUEUE_KEY.exec(key.slice(start.length))?.[1]
      if (name && !/:(?:job|batch|cron|dlq):/.test(`${name}:`)) add(name)
    }
  }
  const registered = normalizeHash(await client.send('HGETALL', [registryKey(prefix)])) ?? {}
  for (const keyPrefix of Object.values(registered)) add(keyPrefix.slice(start.length))

  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name))
}
