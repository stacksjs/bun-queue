#!/usr/bin/env bun
import process from 'node:process'
import { Queue } from '@stacksjs/bun-queue'
import { serveDashboard } from './index'

export interface DashboardCliOptions {
  port: number
  host: string
  broadcastPort?: number | false
  redisUrl?: string
  redisHost: string
  redisPort: number
  redisPassword?: string
  redisDb: number
  prefix: string
  queues: string[]
  authUser?: string
  authPass?: string
  cliPasswordWarning: boolean
  help: boolean
}

const KNOWN_QUEUE_SUFFIXES = new Set(['waiting', 'active', 'completed', 'failed', 'delayed', 'paused', 'prioritized'])

function parsePort(raw: string, flag: string): number {
  const value = Number.parseInt(raw, 10)
  if (!Number.isInteger(value) || value < 0 || value > 65535) {
    throw new Error(`Invalid port for ${flag}: "${raw}"`)
  }
  return value
}

export function parseRedisHostPort(raw: string): { host: string, port?: number, url?: string } {
  if (raw.startsWith('redis://') || raw.startsWith('rediss://')) {
    return { host: raw, url: raw }
  }
  // Support IPv6 bracket syntax: [::1]:6379
  const ipv6 = raw.match(/^\[([^\]]+)\](?::(\d+))?$/)
  if (ipv6) {
    return {
      host: `[${ipv6[1]}]`,
      port: ipv6[2] ? parsePort(ipv6[2], '--redis') : undefined,
    }
  }
  const lastColon = raw.lastIndexOf(':')
  if (lastColon !== -1 && raw.indexOf(':') === lastColon) {
    return {
      host: raw.slice(0, lastColon),
      port: parsePort(raw.slice(lastColon + 1), '--redis'),
    }
  }
  return { host: raw }
}

export function buildRedisUrl(opts: Pick<DashboardCliOptions, 'redisUrl' | 'redisHost' | 'redisPort' | 'redisPassword' | 'redisDb'>): string {
  if (opts.redisUrl) {
    return opts.redisUrl
  }
  const encodedPassword = opts.redisPassword ? `:${encodeURIComponent(opts.redisPassword)}@` : ''
  return `redis://${encodedPassword}${opts.redisHost}:${opts.redisPort}/${opts.redisDb}`
}

export function extractQueueNameFromKey(key: string, prefix: string): string | null {
  const prefixPart = `${prefix}:`
  if (!key.startsWith(prefixPart)) return null
  const rest = key.slice(prefixPart.length)
  const lastColon = rest.lastIndexOf(':')
  if (lastColon === -1) return null
  const suffix = rest.slice(lastColon + 1)
  if (!KNOWN_QUEUE_SUFFIXES.has(suffix)) return null

  let queueName = rest.slice(0, lastColon)
  if (!queueName || queueName.includes(':job:') || queueName.includes(':batch:')) return null

  // Unwrap Redis Cluster hash tags `{queueName}` when clusterHashTags is enabled
  if (queueName.startsWith('{') && queueName.endsWith('}') && queueName.length > 2) {
    queueName = queueName.slice(1, -1)
  }
  return queueName
}

export function parseArgs(argv: string[] = process.argv.slice(2)): DashboardCliOptions {
  const opts: DashboardCliOptions = {
    port: 4400,
    host: '127.0.0.1',
    broadcastPort: undefined,
    redisUrl: process.env.REDIS_URL,
    redisHost: '127.0.0.1',
    redisPort: 6379,
    redisPassword: process.env.REDIS_PASSWORD,
    redisDb: 0,
    prefix: 'queue',
    queues: [],
    authUser: process.env.DASHBOARD_AUTH_USER,
    authPass: process.env.DASHBOARD_AUTH_PASS,
    cliPasswordWarning: false,
    help: false,
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = argv[i + 1]

    if (arg === '--help' || arg === '-h') {
      opts.help = true
      return opts
    }
    if ((arg === '--port' || arg === '-p') && next) {
      opts.port = parsePort(next, arg)
      i++
    }
    else if (arg === '--host' && next) {
      opts.host = next
      i++
    }
    else if (arg === '--broadcast-port' && next) {
      opts.broadcastPort = next === 'false' ? false : parsePort(next, arg)
      i++
    }
    else if (arg === '--no-ws') {
      opts.broadcastPort = false
    }
    else if (arg === '--redis' && next) {
      const parsed = parseRedisHostPort(next)
      if (parsed.url) {
        opts.redisUrl = parsed.url
      }
      else {
        opts.redisUrl = undefined
        opts.redisHost = parsed.host
        if (parsed.port !== undefined) opts.redisPort = parsed.port
      }
      i++
    }
    else if (arg === '--redis-password' && next) {
      opts.redisPassword = next
      opts.cliPasswordWarning = true
      i++
    }
    else if (arg === '--redis-db' && next) {
      const db = Number.parseInt(next, 10)
      if (!Number.isInteger(db) || db < 0) {
        throw new Error(`Invalid Redis DB index: "${next}"`)
      }
      opts.redisDb = db
      i++
    }
    else if (arg === '--prefix' && next) {
      opts.prefix = next
      i++
    }
    else if (arg === '--queues' && next) {
      opts.queues = next.split(',').map(s => s.trim()).filter(Boolean)
      i++
    }
    else if (arg === '--auth-user' && next) {
      opts.authUser = next
      i++
    }
    else if (arg === '--auth-pass' && next) {
      opts.authPass = next
      opts.cliPasswordWarning = true
      i++
    }
  }

  return opts
}

/**
 * Stream-discover queue names via SCAN without buffering all job keys in memory.
 */
async function discoverQueues(redisUrl: string, prefix: string): Promise<string[]> {
  const { RedisClient } = await import('bun')
  const client = new RedisClient(redisUrl)

  try {
    const names = new Set<string>()
    let cursor = '0'
    let iterations = 0
    const maxIterations = 2000

    do {
      const result = (await client.send('SCAN', [cursor, 'MATCH', `${prefix}:*`, 'COUNT', '500'])) as [string, string[]]
      if (!Array.isArray(result) || result.length < 2) break
      cursor = String(result[0] ?? '0')
      const batch = Array.isArray(result[1]) ? result[1] : []

      for (const key of batch) {
        const name = extractQueueNameFromKey(String(key), prefix)
        if (name) names.add(name)
      }
      iterations++
    } while (cursor !== '0' && iterations < maxIterations)

    return Array.from(names).sort()
  }
  finally {
    try {
      client.close()
    }
    catch {
      // ignore close errors
    }
  }
}

function printHelp(): void {
  // eslint-disable-next-line no-console
  console.log(`
bun-queue dashboard

Usage:
  bunx @stacksjs/bun-queue-dashboard [options]

Options:
  --port <number>           Dashboard HTTP + WebSocket port (default: 4400)
  --host <host>             Bind host (default: 127.0.0.1)
  --broadcast-port <number> Optional separate WebSocket port (default: same port at /ws)
  --no-ws                   Disable WebSocket broadcasting
  --redis <host:port|url>   Redis connection (default: 127.0.0.1:6379 or REDIS_URL)
  --redis-password <pass>   Redis password (prefer REDIS_PASSWORD env var)
  --redis-db <number>       Redis database (default: 0)
  --prefix <string>         Queue key prefix (default: queue)
  --queues <names>          Comma-separated queue names (auto-discovers if omitted)
  --auth-user <user>        Enable Basic Auth username (or DASHBOARD_AUTH_USER env var)
  --auth-pass <pass>        Enable Basic Auth password (prefer DASHBOARD_AUTH_PASS env var)
  -h, --help                Show this help
`)
}

async function main(): Promise<void> {
  const opts = parseArgs()
  if (opts.help) {
    printHelp()
    process.exit(0)
  }

  if (opts.cliPasswordWarning) {
    // eslint-disable-next-line no-console
    console.warn('Warning: Passing passwords via CLI flags exposes them in process listings. Prefer REDIS_PASSWORD / DASHBOARD_AUTH_PASS environment variables.')
  }

  const redisUrl = buildRedisUrl(opts)

  // eslint-disable-next-line no-console
  console.log('bun-queue dashboard')

  let queueNames = opts.queues
  if (queueNames.length === 0) {
    try {
      queueNames = await discoverQueues(redisUrl, opts.prefix)
      if (queueNames.length === 0) {
        // eslint-disable-next-line no-console
        console.log('No queues found in Redis. Starting with empty dashboard.')
      }
      else {
        // eslint-disable-next-line no-console
        console.log(`Discovered ${queueNames.length} queue(s): ${queueNames.join(', ')}`)
      }
    }
    catch (err) {
      // eslint-disable-next-line no-console
      console.error(`Failed to discover queues: ${err instanceof Error ? err.message : err}`)
    }
  }

  const queues = queueNames.map(name => new Queue(name, {
    driver: 'redis',
    redis: { url: redisUrl },
    prefix: opts.prefix,
    logLevel: 'silent',
    metrics: { enabled: true },
  }))

  const authEnabled = Boolean(opts.authUser || opts.authPass)
  const handle = await serveDashboard({
    port: opts.port,
    host: opts.host,
    broadcastPort: opts.broadcastPort,
    queues,
    auth: authEnabled
      ? {
          enabled: true,
          username: opts.authUser || 'admin',
          password: opts.authPass || '',
        }
      : undefined,
  })

  // Cross-process live update bridge: diff Redis counts every 2s so external workers
  // trigger dashboard WS updates even when running in separate processes.
  const prevCounts = new Map<string, Record<string, number>>()
  let diffTimer: ReturnType<typeof setInterval> | null = null
  let diffInFlight = false
  if (handle.broadcast && queues.length > 0) {
    const broadcast = handle.broadcast
    diffTimer = setInterval(async () => {
      if (diffInFlight) return
      diffInFlight = true
      try {
        await Promise.allSettled(queues.map(async (q) => {
          const counts = (await q.getJobCounts()) as unknown as Record<string, number>
          const prev = prevCounts.get(q.name)
          prevCounts.set(q.name, counts)
          if (!prev) return

          if ((counts.completed || 0) > (prev.completed || 0)) {
            broadcast.broadcast('dashboard', 'job.completed', { queue: q.name, count: counts.completed, timestamp: Date.now() })
          }
          if ((counts.failed || 0) > (prev.failed || 0)) {
            broadcast.broadcast('dashboard', 'job.failed', { queue: q.name, count: counts.failed, timestamp: Date.now() })
          }
          if ((counts.waiting || 0) > (prev.waiting || 0)) {
            broadcast.broadcast('dashboard', 'job.added', { queue: q.name, count: counts.waiting, timestamp: Date.now() })
          }
          if ((counts.active || 0) !== (prev.active || 0)) {
            broadcast.broadcast('dashboard', 'job.active', { queue: q.name, count: counts.active, timestamp: Date.now() })
          }
        }))
      }
      catch {
        // ignore transient Redis polling error
      }
      finally {
        diffInFlight = false
      }
    }, 2000)
    if (typeof (diffTimer as any).unref === 'function') {
      ;(diffTimer as any).unref()
    }
  }

  // eslint-disable-next-line no-console
  console.log(`Dashboard listening at http://${handle.host}:${handle.port}${handle.wsUrl ? ` (WS: ${handle.wsUrl})` : ''}`)

  const shutdown = async (): Promise<void> => {
    if (diffTimer) clearInterval(diffTimer)
    await handle.close()
    await Promise.allSettled(queues.map(q => q.close()))
    process.exit(0)
  }

  process.once('SIGINT', () => { void shutdown() })
  process.once('SIGTERM', () => { void shutdown() })
}

if (import.meta.main) {
  main().catch((err) => {
    // eslint-disable-next-line no-console
    console.error('Fatal:', err)
    process.exit(1)
  })
}
