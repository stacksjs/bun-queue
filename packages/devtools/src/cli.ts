#!/usr/bin/env bun
import process from 'node:process'
import { Queue, scanKeys } from '@stacksjs/bun-queue'
import { serveDashboard } from './index'

export interface DashboardCliOptions {
  port: number
  host: string
  broadcastPort: number
  redisUrl?: string
  redisHost: string
  redisPort: number
  redisPassword?: string
  redisDb: number
  prefix: string
  queues: string[]
  help: boolean
}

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

export function parseArgs(argv: string[] = process.argv.slice(2)): DashboardCliOptions {
  const opts: DashboardCliOptions = {
    port: 4400,
    host: '127.0.0.1',
    broadcastPort: 6001,
    redisUrl: process.env.REDIS_URL,
    redisHost: '127.0.0.1',
    redisPort: 6379,
    redisPassword: process.env.REDIS_PASSWORD,
    redisDb: 0,
    prefix: 'queue',
    queues: [],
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
      opts.broadcastPort = parsePort(next, arg)
      i++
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
  }

  return opts
}

async function discoverQueues(redisUrl: string, prefix: string): Promise<string[]> {
  const { RedisClient } = await import('bun')
  const client = new RedisClient(redisUrl)

  try {
    const names = new Set<string>()
    const knownSuffixes = new Set(['waiting', 'active', 'completed', 'failed', 'delayed', 'paused'])
    const keys = await scanKeys(client, `${prefix}:*`, 500)
    const prefixPart = `${prefix}:`

    for (const key of keys) {
      if (!key.startsWith(prefixPart)) continue
      const rest = key.slice(prefixPart.length)
      const lastColon = rest.lastIndexOf(':')
      if (lastColon === -1) continue
      const suffix = rest.slice(lastColon + 1)
      const queueName = rest.slice(0, lastColon)
      if (knownSuffixes.has(suffix) && queueName && !queueName.includes(':job:')) {
        names.add(queueName)
      }
    }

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
  --port <number>           Dashboard port (default: 4400)
  --host <host>             Bind host (default: 127.0.0.1)
  --broadcast-port <number> WebSocket port (default: 6001)
  --redis <host:port|url>   Redis connection (default: 127.0.0.1:6379 or REDIS_URL)
  --redis-password <pass>   Redis password (or set REDIS_PASSWORD env var)
  --redis-db <number>       Redis database (default: 0)
  --prefix <string>         Queue key prefix (default: queue)
  --queues <names>          Comma-separated queue names (auto-discovers if omitted)
  -h, --help                Show this help
`)
}

async function main(): Promise<void> {
  const opts = parseArgs()
  if (opts.help) {
    printHelp()
    process.exit(0)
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

  const handle = await serveDashboard({
    port: opts.port,
    host: opts.host,
    broadcastPort: opts.broadcastPort,
    queues,
  })

  const shutdown = async () => {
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
