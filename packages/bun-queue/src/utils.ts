import type { BackoffOptions, JobOptions, QueueConfig } from './types'
import { RedisClient } from 'bun'
import process from 'node:process'
import { config } from './config'
import { DatabaseRedisClient, MemoryRedisClient } from './drivers'

const MAX_BACKOFF_MS = 24 * 60 * 60 * 1000 * 30 // 30 days cap to prevent overflow to Infinity

/**
 * Resolves the connection URL for Redis / Dragonfly / Valkey drivers.
 * When `driver` is explicitly specified on `queueConfig`, that driver's URL
 * and environment variable take priority before falling back to the generic
 * dragonfly > valkey > redis precedence.
 */
export function resolveRedisUrl(queueConfig?: QueueConfig): string {
  const cfg = queueConfig || config
  const driver = cfg.driver

  if (driver === 'redis') {
    return (
      cfg.redis?.url
      || process.env.REDIS_URL
      || 'redis://localhost:6379'
    )
  }

  if (driver === 'valkey') {
    return (
      cfg.valkey?.url
      || process.env.VALKEY_URL
      || cfg.redis?.url
      || process.env.REDIS_URL
      || 'redis://localhost:6379'
    )
  }

  if (driver === 'dragonfly') {
    return (
      cfg.dragonfly?.url
      || process.env.DRAGONFLY_URL
      || cfg.redis?.url
      || process.env.REDIS_URL
      || 'redis://localhost:6379'
    )
  }

  return (
    cfg.dragonfly?.url
    || cfg.valkey?.url
    || cfg.redis?.url
    || process.env.DRAGONFLY_URL
    || process.env.VALKEY_URL
    || process.env.REDIS_URL
    || 'redis://localhost:6379'
  )
}

/** The start of every key a queue stores. */
export function queueKeyPrefix(name: string, options?: Pick<QueueConfig, 'prefix' | 'clusterHashTags'>): string {
  const prefix = options?.prefix ?? config.prefix ?? 'queue'
  const useHashTags = options?.clusterHashTags ?? config.clusterHashTags ?? false
  return useHashTags ? `${prefix}:{${name}}` : `${prefix}:${name}`
}

/**
 * Checks whether the config supplies a caller-owned client instance.
 */
export function hasExternalClient(queueConfig?: QueueConfig): boolean {
  const cfg = queueConfig || config
  return Boolean(cfg.dragonfly?.client || cfg.valkey?.client || cfg.redis?.client)
}

/**
 * Gets a Redis-compatible client (Redis, Dragonfly, Valkey, Memory, or SQLite Database)
 * from the config or creates a new one.
 */
export function getRedisClient(queueConfig?: QueueConfig): RedisClient {
  const cfg = queueConfig || config
  const driver = cfg.driver ?? config.driver

  if (driver === 'memory') {
    return new MemoryRedisClient(cfg.memory?.store) as unknown as RedisClient
  }

  if (driver === 'database') {
    return new DatabaseRedisClient({
      path: cfg.database?.path ?? config.database?.path,
      table: cfg.database?.table || cfg.table || config.database?.table,
      db: cfg.database?.db ?? config.database?.db,
    }) as unknown as RedisClient
  }

  const existingClient = cfg.dragonfly?.client || cfg.valkey?.client || cfg.redis?.client
  if (existingClient) {
    return existingClient
  }

  return new RedisClient(resolveRedisUrl(cfg))
}

/**
 * Generates a cryptographically strong unique ID.
 */
export function generateId(): string {
  return crypto.randomUUID()
}

function stripUndefined<T extends Record<string, any>>(obj?: T): Partial<T> {
  if (!obj) return {}
  const out: Partial<T> = {}
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) {
      (out as Record<string, any>)[k] = v
    }
  }
  return out
}

/**
 * Merges job options with global defaults and optional queue-level defaults,
 * ignoring explicit `undefined` values so defaults are preserved.
 */
export function mergeOptions(options?: JobOptions, queueDefaults?: JobOptions): JobOptions {
  return {
    ...stripUndefined(config.defaultJobOptions),
    ...stripUndefined(queueDefaults),
    ...stripUndefined(options),
  }
}

/**
 * Resolves a backoff setting into the delay, in milliseconds, to wait before
 * the next attempt.
 */
export function backoffDelay(backoff: BackoffOptions | undefined, attemptsMade: number): number {
  if (!backoff)
    return 0

  if (Array.isArray(backoff)) {
    if (backoff.length === 0)
      return 0

    const index = Math.min(Math.max(attemptsMade - 1, 0), backoff.length - 1)
    const delay = Number(backoff[index])
    return Number.isFinite(delay) && delay > 0 ? Math.min(delay, MAX_BACKOFF_MS) : 0
  }

  const base = Number(backoff.delay)
  if (!Number.isFinite(base) || base <= 0)
    return 0

  let computed: number
  if (backoff.type === 'exponential') {
    const exponent = Math.min(Math.max(attemptsMade - 1, 0), 30)
    const delay = base * 2 ** exponent
    computed = Number.isFinite(delay) ? Math.min(delay, MAX_BACKOFF_MS) : MAX_BACKOFF_MS
  }
  else {
    computed = Math.min(base, MAX_BACKOFF_MS)
  }

  if (backoff.jitter === true) {
    return Math.floor(Math.random() * computed)
  }
  if (typeof backoff.jitter === 'number' && Number.isFinite(backoff.jitter) && backoff.jitter > 0) {
    const factor = Math.min(1, backoff.jitter)
    const spread = computed * factor
    const jittered = computed - spread + (Math.random() * 2 * spread)
    return Math.min(MAX_BACKOFF_MS, Math.max(0, Math.floor(jittered)))
  }

  return computed
}

let lastPrioritySeq = 0

/**
 * Encode a numeric priority (higher = processed first) + cross-process time-ordered
 * monotonic sequence into an IEEE-754 exact integer ZSET score (lower score = popped first).
 */
export function encodePriorityScore(priority: number, seq?: number): number {
  const clamped = Math.max(-1_000_000, Math.min(1_000_000, Math.floor(priority)))
  let nextSeq: number
  if (seq !== undefined) {
    nextSeq = ((Math.floor(seq) % 1_000_000_000) + 1_000_000_000) % 1_000_000_000
  }
  else {
    const timeSlot = (Date.now() % 86_400_000) * 10
    lastPrioritySeq = (timeSlot > lastPrioritySeq ? timeSlot : lastPrioritySeq + 1) % 1_000_000_000
    nextSeq = lastPrioritySeq
  }
  return (1_000_000 - clamped) * 1_000_000_000 + nextSeq
}

/**
 * Return the inclusive `[min, max]` ZSET score range covering all jobs at `priority`.
 */
export function priorityScoreRange(priority: number): [number, number] {
  const clamped = Math.max(-1_000_000, Math.min(1_000_000, Math.floor(priority)))
  const min = (1_000_000 - clamped) * 1_000_000_000
  return [min, min + 999_999_999]
}

/**
 * Decode the priority level back from an encoded ZSET score.
 */
export function decodePriorityFromScore(score: number): number {
  return 1_000_000 - Math.floor(score / 1_000_000_000)
}

/**
 * Safely serialize job payload data, throwing a clear error for unserializable values.
 */
export function safeSerializeJobData(data: unknown): string {
  if (data === undefined) return 'null'
  const serialized = JSON.stringify(data)
  if (serialized === undefined) {
    throw new TypeError('Job data must be JSON-serializable (cannot serialize top-level function or symbol)')
  }
  return serialized
}

/**
 * Gets key with prefix.
 */
export function getKey(key: string, prefix?: string): string {
  const keyPrefix = prefix || config.prefix || 'queue'
  return `${keyPrefix}:${key}`
}

/**
 * Normalize Redis HGETALL replies (both Bun object format and ioredis flat-array format).
 */
export function normalizeHash(raw: unknown): Record<string, string> | null {
  if (!raw) return null
  if (Array.isArray(raw)) {
    if (raw.length === 0) return null
    const obj: Record<string, string> = {}
    for (let i = 0; i < raw.length; i += 2) {
      obj[String(raw[i])] = String(raw[i + 1] ?? '')
    }
    return obj
  }
  if (typeof raw === 'object') {
    const obj = raw as Record<string, string>
    return Object.keys(obj).length > 0 ? obj : null
  }
  return null
}

function safeJsonParse<T>(raw: string | undefined, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  }
  catch {
    return fallback
  }
}

export interface ParsedJobHash {
  id: string
  name: string
  data: any
  opts: JobOptions
  progress: number
  delay: number
  timestamp: number
  attemptsMade: number
  stalledCount: number
  stacktrace: string[]
  returnvalue: any
  finishedOn?: number
  processedOn?: number
  heartbeatAt?: number
  failedReason?: string
  dependencies: string[]
  expiresAt?: number
  traceparent?: string
  tracestate?: string
  dedupKey?: string
}

/**
 * Generate a valid W3C Trace Context `traceparent` header (`00-<32hex>-<16hex>-01`).
 */
export function generateTraceparent(): string {
  const bytes = new Uint8Array(24)
  crypto.getRandomValues(bytes)
  let traceId = ''
  for (let i = 0; i < 16; i++) traceId += bytes[i].toString(16).padStart(2, '0')
  let spanId = ''
  for (let i = 16; i < 24; i++) spanId += bytes[i].toString(16).padStart(2, '0')
  return `00-${traceId}-${spanId}-01`
}

/**
 * Parses Redis hash into a job object safely.
 */
export function parseJob(hash: Record<string, string> | null | undefined): ParsedJobHash | null {
  if (!hash || Object.keys(hash).length === 0 || !hash.id)
    return null

  const toOptNum = (v?: string): number | undefined => {
    if (!v) return undefined
    const n = Number(v)
    return Number.isFinite(n) ? n : undefined
  }

  return {
    id: hash.id || '',
    name: hash.name || '',
    data: safeJsonParse(hash.data, {}),
    opts: safeJsonParse<JobOptions>(hash.opts, {}),
    progress: Number(hash.progress || 0) || 0,
    delay: Number(hash.delay || 0) || 0,
    timestamp: Number(hash.timestamp || 0) || 0,
    attemptsMade: Number(hash.attemptsMade || 0) || 0,
    stalledCount: Number(hash.stalledCount || 0) || 0,
    stacktrace: safeJsonParse<string[]>(hash.stacktrace, []),
    returnvalue: safeJsonParse<any>(hash.returnvalue, null),
    finishedOn: toOptNum(hash.finishedOn),
    processedOn: toOptNum(hash.processedOn),
    heartbeatAt: toOptNum(hash.heartbeatAt),
    failedReason: hash.failedReason || undefined,
    dependencies: safeJsonParse<string[]>(hash.dependencies, []),
    expiresAt: toOptNum(hash.expiresAt),
    traceparent: hash.traceparent || undefined,
    tracestate: hash.tracestate || undefined,
    dedupKey: hash.dedupKey || undefined,
  }
}

/**
 * Incrementally scan Redis keys matching a pattern without blocking Redis via KEYS.
 */
export async function scanKeys(client: RedisClient, pattern: string, count = 200): Promise<string[]> {
  const found = new Set<string>()
  let cursor = '0'
  do {
    const reply = await client.send('SCAN', [cursor, 'MATCH', pattern, 'COUNT', String(count)]) as [string, string[]]
    if (!Array.isArray(reply) || reply.length < 2) break
    cursor = String(reply[0])
    const batch = reply[1]
    if (Array.isArray(batch)) {
      for (const k of batch) {
        found.add(String(k))
      }
    }
  } while (cursor !== '0')
  return Array.from(found)
}

/**
 * Drop the options that only applied to a job's first submission. Its dedup window would
 * suppress the job being enqueued again, and its TTL may already have run out.
 */
export function withoutSubmissionLimits(opts: JobOptions): JobOptions {
  const { deduplication: _deduplication, ttl: _ttl, expiresAt: _expiresAt, ...rest } = opts
  return rest
}

/**
 * Wait for the specified number of milliseconds.
 */
export function wait(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * Normalize an unknown thrown value into an Error instance.
 */
export function toError(value: unknown): Error {
  if (value instanceof Error) return value
  return new Error(typeof value === 'string' ? value : String(value))
}
