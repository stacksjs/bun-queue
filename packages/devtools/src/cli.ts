#!/usr/bin/env bun
import type { DashboardConfig, RedisConfig } from './types'
import process from 'node:process'
import { serveDashboard } from './index'

export interface DashboardCliOptions {
  config: DashboardConfig
  /** Whether a password was passed as an argument, where other users can see it. */
  passwordInArguments: boolean
  help: boolean
}

const HELP = `
bun-queue dashboard

Usage:
  bunx @stacksjs/bun-queue-dashboard [options]

Options:
  --port <number>           Dashboard HTTP + WebSocket port (default: 4400)
  --host <host>             Bind host (default: 127.0.0.1)
  --broadcast-port <number> Optional separate WebSocket port (default: same port at /ws)
  --no-ws                   Disable live updates over WebSocket
  --redis <host:port|url>   Redis connection (default: REDIS_URL or 127.0.0.1:6379)
  --redis-password <pass>   Redis password, instead of the one in the URL (prefer REDIS_PASSWORD env var)
  --redis-db <number>       Redis database, instead of the one in the URL (default: 0)
  --prefix <string>         Queue key prefix (default: queue)
  --queues <names>          Comma-separated queue names (default: all, including new ones)
  --auth-user <user>        Basic Auth username (default: DASHBOARD_AUTH_USER or admin)
  --auth-pass <pass>        Enable Basic Auth with this password (prefer DASHBOARD_AUTH_PASS env var)
  --read-only               Refuse every change, and hide the buttons for them
  --demo                    Show made-up queues instead of connecting to Redis
  -h, --help                Show this help
`

function parseInteger(raw: string, flag: string, max = Number.MAX_SAFE_INTEGER): number {
  const value = Number(raw)
  if (!/^\d+$/.test(raw) || value > max) throw new Error(`Invalid value for ${flag}: "${raw}"`)
  return value
}

function parseRedisAddress(raw: string): string {
  const url = /^rediss?:\/\//.test(raw) ? raw : `redis://${raw}`
  if (!URL.canParse(url)) throw new Error(`Invalid value for --redis: "${raw}"`)
  return url
}

export function parseArgs(
  argv: string[] = process.argv.slice(2),
  env: Record<string, string | undefined> = process.env,
): DashboardCliOptions {
  const config: DashboardConfig = {}
  const redis: RedisConfig = {}
  let user = env.DASHBOARD_AUTH_USER
  let password = env.DASHBOARD_AUTH_PASS
  let passwordInArguments = false

  const switches: Record<string, () => void> = {
    '--no-ws': () => { config.broadcastPort = false },
    '--read-only': () => { config.readOnly = true },
    '--demo': () => { config.demo = true },
  }
  const options: Record<string, (value: string) => void> = {
    '--port': (value) => { config.port = parseInteger(value, '--port', 65535) },
    '--host': (value) => { config.host = value },
    '--broadcast-port': (value) => {
      config.broadcastPort = value === 'false' ? false : parseInteger(value, '--broadcast-port', 65535)
    },
    '--redis': (value) => { redis.url = parseRedisAddress(value) },
    '--redis-password': (value) => {
      redis.password = value
      passwordInArguments = true
    },
    '--redis-db': (value) => { redis.db = parseInteger(value, '--redis-db') },
    '--prefix': (value) => { redis.prefix = value },
    '--queues': (value) => { redis.queues = value.split(',').map(name => name.trim()).filter(Boolean) },
    '--auth-user': (value) => { user = value },
    '--auth-pass': (value) => {
      password = value
      passwordInArguments = true
    },
  }

  for (let i = 0; i < argv.length; i++) {
    const [, name, inlineValue] = /^(--[^=]+)=(.*)$/s.exec(argv[i]) ?? [undefined, argv[i], undefined]
    const flag = name === '-p' ? '--port' : name
    if (flag === '--help' || flag === '-h') return { config, passwordInArguments, help: true }
    if (Object.hasOwn(switches, flag) && inlineValue === undefined) {
      switches[flag]()
      continue
    }
    if (!Object.hasOwn(options, flag)) throw new Error(`Unknown option: ${argv[i]}`)
    const value = inlineValue ?? argv[++i]
    if (!value) throw new Error(`Missing value for ${flag}`)
    options[flag](value)
  }

  // Half a login, or an environment variable that came out empty, must not mean "no login"
  if (user !== undefined || password !== undefined) {
    if (!password) throw new Error('No dashboard password given. Set DASHBOARD_AUTH_PASS, or unset DASHBOARD_AUTH_USER to run without a login.')
    config.auth = { enabled: true, username: user || 'admin', password }
  }

  if (!config.demo) {
    redis.url ??= env.REDIS_URL || undefined
    if (redis.password === undefined && env.REDIS_PASSWORD && !(redis.url && new URL(redis.url).password)) {
      redis.password = env.REDIS_PASSWORD
    }
    config.redis = redis
  }
  return { config, passwordInArguments, help: false }
}

/* eslint-disable no-console */
async function main(): Promise<void> {
  const { config, passwordInArguments, help } = parseArgs()
  if (help) {
    console.log(HELP)
    return
  }
  if (passwordInArguments) {
    console.warn('Warning: Passing passwords via CLI flags exposes them in process listings. Prefer REDIS_PASSWORD / DASHBOARD_AUTH_PASS environment variables.')
  }

  const handle = await serveDashboard(config)
  console.log(`Dashboard listening at http://${handle.host}:${handle.port}${handle.wsUrl ? ` (WS: ${handle.wsUrl})` : ''}`)

  const shutdown = async (): Promise<void> => {
    await handle.close()
    process.exit(0)
  }
  process.once('SIGINT', () => { void shutdown() })
  process.once('SIGTERM', () => { void shutdown() })
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(`Error: ${err instanceof Error ? err.message : err}`)
    process.exit(1)
  })
}
