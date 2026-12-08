import type { LocalScriptExecutor } from '../commands/script-loader'
import type { ScriptName } from '../commands/scripts'
import type { SyncRedisOps } from './script-executor'
import { executeBundledScriptSync } from './script-executor'

type EntryType = 'string' | 'hash' | 'list' | 'set' | 'zset'

interface StoreEntry {
  type: EntryType
  value: any
  expiresAt?: number
}

function globToRegExp(pattern: string): RegExp {
  let regex = '^'
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === '*') regex += '.*'
    else if (ch === '?') regex += '.'
    else if ('\\^$.|+()[]{}'.includes(ch)) regex += `\\${ch}`
    else regex += ch
  }
  regex += '$'
  return new RegExp(regex)
}

function wrongTypeError(): Error {
  return new Error('WRONGTYPE Operation against a key holding the wrong kind of value')
}

/**
 * Shared in-memory Redis-compatible backing store with strict type checking
 * and millisecond-accurate TTL expiry.
 */
export class MemoryStore {
  private readonly entries = new Map<string, StoreEntry>()

  clear(): void {
    this.entries.clear()
  }

  private getEntry(key: string): StoreEntry | undefined {
    const entry = this.entries.get(key)
    if (!entry) return undefined
    if (entry.expiresAt !== undefined && Date.now() >= entry.expiresAt) {
      this.entries.delete(key)
      return undefined
    }
    return entry
  }

  private requireType<T>(key: string, expected: EntryType, create: () => T): T {
    const entry = this.getEntry(key)
    if (!entry) {
      const value = create()
      this.entries.set(key, { type: expected, value })
      return value
    }
    if (entry.type !== expected) {
      throw wrongTypeError()
    }
    return entry.value as T
  }

  private readType<T>(key: string, expected: EntryType): T | undefined {
    const entry = this.getEntry(key)
    if (!entry) return undefined
    if (entry.type !== expected) {
      throw wrongTypeError()
    }
    return entry.value as T
  }

  private pruneIfEmpty(key: string, entry: StoreEntry): void {
    if (
      (entry.type === 'list' && (entry.value as string[]).length === 0)
      || (entry.type === 'set' && (entry.value as Set<string>).size === 0)
      || (entry.type === 'zset' && (entry.value as Map<string, number>).size === 0)
      || (entry.type === 'hash' && (entry.value as Map<string, string>).size === 0)
    ) {
      this.entries.delete(key)
    }
  }

  readonly ops: SyncRedisOps = {
    get: (key: string): string | null => {
      const val = this.readType<string>(key, 'string')
      return val ?? null
    },

    set: (key: string, value: string, opts?: { nx?: boolean, px?: number, ex?: number }): 'OK' | null => {
      if (opts?.nx && this.getEntry(key) !== undefined) {
        return null
      }
      const expiresAt = opts?.px !== undefined
        ? Date.now() + opts.px
        : opts?.ex !== undefined
          ? Date.now() + opts.ex * 1000
          : undefined
      if (expiresAt !== undefined && expiresAt <= Date.now()) {
        this.entries.delete(key)
        return 'OK'
      }
      this.entries.set(key, { type: 'string', value: String(value), expiresAt })
      return 'OK'
    },

    del: (...keys: string[]): number => {
      let deleted = 0
      for (const k of keys) {
        if (this.entries.delete(k)) deleted += 1
      }
      return deleted
    },

    exists: (key: string): number => (this.getEntry(key) !== undefined ? 1 : 0),

    incr: (key: string): number => {
      const current = this.readType<string>(key, 'string')
      const entry = this.entries.get(key)
      const num = current === undefined ? 0 : Number.parseInt(current, 10)
      if (Number.isNaN(num)) {
        throw new Error('ERR value is not an integer or out of range')
      }
      const next = num + 1
      this.entries.set(key, { type: 'string', value: String(next), expiresAt: entry?.expiresAt })
      return next
    },

    expire: (key: string, seconds: number): number => {
      const entry = this.getEntry(key)
      if (!entry) return 0
      if (seconds <= 0) {
        this.entries.delete(key)
        return 1
      }
      entry.expiresAt = Date.now() + seconds * 1000
      return 1
    },

    pexpire: (key: string, ms: number): number => {
      const entry = this.getEntry(key)
      if (!entry) return 0
      if (ms <= 0) {
        this.entries.delete(key)
        return 1
      }
      entry.expiresAt = Date.now() + ms
      return 1
    },

    hget: (key: string, field: string): string | null => {
      const map = this.readType<Map<string, string>>(key, 'hash')
      return map?.get(field) ?? null
    },

    hset: (key: string, ...fieldValues: string[]): number => {
      const map = this.requireType<Map<string, string>>(key, 'hash', () => new Map())
      let added = 0
      for (let i = 0; i < fieldValues.length; i += 2) {
        const field = String(fieldValues[i])
        const value = String(fieldValues[i + 1] ?? '')
        if (!map.has(field)) added += 1
        map.set(field, value)
      }
      return added
    },

    hdel: (key: string, ...fields: string[]): number => {
      const map = this.readType<Map<string, string>>(key, 'hash')
      if (!map) return 0
      let deleted = 0
      for (const f of fields) {
        if (map.delete(f)) deleted += 1
      }
      const entry = this.entries.get(key)
      if (entry) this.pruneIfEmpty(key, entry)
      return deleted
    },

    hincrby: (key: string, field: string, increment: number): number => {
      const map = this.requireType<Map<string, string>>(key, 'hash', () => new Map())
      const current = map.get(field)
      const num = current === undefined ? 0 : Number.parseInt(current, 10)
      if (Number.isNaN(num)) {
        throw new Error('ERR hash value is not an integer')
      }
      const next = num + increment
      map.set(field, String(next))
      return next
    },

    lpush: (key: string, ...values: string[]): number => {
      const list = this.requireType<string[]>(key, 'list', () => [])
      for (const v of values) {
        list.unshift(String(v))
      }
      return list.length
    },

    rpush: (key: string, ...values: string[]): number => {
      const list = this.requireType<string[]>(key, 'list', () => [])
      for (const v of values) {
        list.push(String(v))
      }
      return list.length
    },

    lpop: (key: string): string | null => {
      const list = this.readType<string[]>(key, 'list')
      if (!list || list.length === 0) return null
      const val = list.shift()!
      const entry = this.entries.get(key)
      if (entry) this.pruneIfEmpty(key, entry)
      return val
    },

    lrange: (key: string, start: number, stop: number): string[] => {
      const list = this.readType<string[]>(key, 'list')
      if (!list || list.length === 0) return []
      const len = list.length
      let s = start < 0 ? len + start : start
      let e = stop < 0 ? len + stop : stop
      if (s < 0) s = 0
      if (e >= len) e = len - 1
      if (s > e || s >= len) return []
      return list.slice(s, e + 1)
    },

    lrem: (key: string, count: number, value: string): number => {
      const list = this.readType<string[]>(key, 'list')
      if (!list) return 0
      const target = String(value)
      let removed = 0
      if (count === 0) {
        for (let i = list.length - 1; i >= 0; i--) {
          if (list[i] === target) {
            list.splice(i, 1)
            removed += 1
          }
        }
      }
      else if (count > 0) {
        for (let i = 0; i < list.length && removed < count;) {
          if (list[i] === target) {
            list.splice(i, 1)
            removed += 1
          }
          else {
            i += 1
          }
        }
      }
      else {
        const limit = -count
        for (let i = list.length - 1; i >= 0 && removed < limit; i--) {
          if (list[i] === target) {
            list.splice(i, 1)
            removed += 1
          }
        }
      }
      const entry = this.entries.get(key)
      if (entry) this.pruneIfEmpty(key, entry)
      return removed
    },

    ltrim: (key: string, start: number, stop: number): 'OK' => {
      const list = this.readType<string[]>(key, 'list')
      if (!list) return 'OK'
      const len = list.length
      let s = start < 0 ? len + start : start
      let e = stop < 0 ? len + stop : stop
      if (s < 0) s = 0
      if (e >= len) e = len - 1
      if (s > e || s >= len) {
        this.entries.delete(key)
        return 'OK'
      }
      const sliced = list.slice(s, e + 1)
      const entry = this.entries.get(key)!
      entry.value = sliced
      this.pruneIfEmpty(key, entry)
      return 'OK'
    },

    lpos: (key: string, value: string): number | null => {
      const list = this.readType<string[]>(key, 'list')
      if (!list) return null
      const idx = list.indexOf(String(value))
      return idx === -1 ? null : idx
    },

    sadd: (key: string, ...members: string[]): number => {
      const set = this.requireType<Set<string>>(key, 'set', () => new Set())
      let added = 0
      for (const m of members) {
        const s = String(m)
        if (!set.has(s)) {
          set.add(s)
          added += 1
        }
      }
      return added
    },

    srem: (key: string, ...members: string[]): number => {
      const set = this.readType<Set<string>>(key, 'set')
      if (!set) return 0
      let removed = 0
      for (const m of members) {
        if (set.delete(String(m))) removed += 1
      }
      const entry = this.entries.get(key)
      if (entry) this.pruneIfEmpty(key, entry)
      return removed
    },

    smembers: (key: string): string[] => {
      const set = this.readType<Set<string>>(key, 'set')
      return set ? Array.from(set) : []
    },

    scard: (key: string): number => {
      const set = this.readType<Set<string>>(key, 'set')
      return set ? set.size : 0
    },

    zadd: (key: string, score: number, member: string): number => {
      const zset = this.requireType<Map<string, number>>(key, 'zset', () => new Map())
      const m = String(member)
      const isNew = !zset.has(m)
      zset.set(m, score)
      return isNew ? 1 : 0
    },

    zrem: (key: string, ...members: string[]): number => {
      const zset = this.readType<Map<string, number>>(key, 'zset')
      if (!zset) return 0
      let removed = 0
      for (const m of members) {
        if (zset.delete(String(m))) removed += 1
      }
      const entry = this.entries.get(key)
      if (entry) this.pruneIfEmpty(key, entry)
      return removed
    },

    zscore: (key: string, member: string): string | null => {
      const zset = this.readType<Map<string, number>>(key, 'zset')
      if (!zset) return null
      const score = zset.get(String(member))
      return score === undefined ? null : String(score)
    },

    zcard: (key: string): number => {
      const zset = this.readType<Map<string, number>>(key, 'zset')
      return zset ? zset.size : 0
    },

    zrange: (key: string, start: number, stop: number, withScores = false): string[] => {
      const zset = this.readType<Map<string, number>>(key, 'zset')
      if (!zset || zset.size === 0) return []
      const sorted = Array.from(zset.entries()).sort((a, b) => (a[1] - b[1]) || a[0].localeCompare(b[0]))
      const len = sorted.length
      let s = start < 0 ? len + start : start
      let e = stop < 0 ? len + stop : stop
      if (s < 0) s = 0
      if (e >= len) e = len - 1
      if (s > e || s >= len) return []
      const out: string[] = []
      for (let i = s; i <= e; i++) {
        out.push(sorted[i][0])
        if (withScores) out.push(String(sorted[i][1]))
      }
      return out
    },

    zrangebyscore: (key: string, min: number, max: number, limit?: { offset: number, count: number }): string[] => {
      const zset = this.readType<Map<string, number>>(key, 'zset')
      if (!zset || zset.size === 0) return []
      const matched = Array.from(zset.entries())
        .filter(([, score]) => score >= min && score <= max)
        .sort((a, b) => (a[1] - b[1]) || a[0].localeCompare(b[0]))
        .map(([member]) => member)
      if (limit) {
        return matched.slice(limit.offset, limit.offset + limit.count)
      }
      return matched
    },

    zremrangebyscore: (key: string, min: number, max: number): number => {
      const zset = this.readType<Map<string, number>>(key, 'zset')
      if (!zset) return 0
      let removed = 0
      for (const [member, score] of zset.entries()) {
        if (score >= min && score <= max) {
          zset.delete(member)
          removed += 1
        }
      }
      const entry = this.entries.get(key)
      if (entry) this.pruneIfEmpty(key, entry)
      return removed
    },
  }

  hgetall(key: string): Record<string, string> {
    const map = this.readType<Map<string, string>>(key, 'hash')
    if (!map) return {}
    const out: Record<string, string> = {}
    for (const [k, v] of map.entries()) {
      out[k] = v
    }
    return out
  }

  llen(key: string): number {
    const list = this.readType<string[]>(key, 'list')
    return list ? list.length : 0
  }

  rpop(key: string): string | null {
    const list = this.readType<string[]>(key, 'list')
    if (!list || list.length === 0) return null
    const val = list.pop()!
    const entry = this.entries.get(key)
    if (entry) this.pruneIfEmpty(key, entry)
    return val
  }

  sismember(key: string, member: string): number {
    const set = this.readType<Set<string>>(key, 'set')
    return set?.has(String(member)) ? 1 : 0
  }

  keys(pattern: string): string[] {
    const re = globToRegExp(pattern)
    const now = Date.now()
    const matched: string[] = []
    for (const [k, entry] of this.entries.entries()) {
      if (entry.expiresAt !== undefined && now >= entry.expiresAt) {
        this.entries.delete(k)
        continue
      }
      if (re.test(k)) matched.push(k)
    }
    return matched
  }

  scan(cursor: number, pattern?: string, count = 100): [string, string[]] {
    const all = this.keys(pattern || '*')
    const slice = all.slice(cursor, cursor + count)
    const nextCursor = cursor + count >= all.length ? '0' : String(cursor + count)
    return [nextCursor, slice]
  }
}

const defaultMemoryStore = new MemoryStore()

export function getDefaultMemoryStore(): MemoryStore {
  return defaultMemoryStore
}

/**
 * High-performance in-memory RedisClient-compatible driver.
 * Implements strict Redis semantics, TTLs, SCAN, and atomic bundled script execution.
 */
export class MemoryRedisClient implements LocalScriptExecutor {
  connected = true
  private readonly store: MemoryStore

  constructor(store?: MemoryStore) {
    this.store = store ?? defaultMemoryStore
  }

  close(): void {
    this.connected = false
  }

  async get(key: string): Promise<string | null> {
    return this.store.ops.get(key)
  }

  async set(key: string, value: string): Promise<'OK'> {
    return this.store.ops.set(key, value) as 'OK'
  }

  async del(...keys: string[]): Promise<number> {
    return this.store.ops.del(...keys)
  }

  async exists(key: string): Promise<boolean> {
    return this.store.ops.exists(key) === 1
  }

  async incr(key: string): Promise<number> {
    return this.store.ops.incr(key)
  }

  async expire(key: string, seconds: number): Promise<number> {
    return this.store.ops.expire(key, seconds)
  }

  async hgetall(key: string): Promise<Record<string, string>> {
    return this.store.hgetall(key)
  }

  async keys(pattern: string): Promise<string[]> {
    return this.store.keys(pattern)
  }

  async execBundledScript(name: ScriptName, keys: string[], args: string[]): Promise<any> {
    return executeBundledScriptSync(this.store.ops, name, keys, args)
  }

  async send(command: string, args: string[] = []): Promise<any> {
    const cmd = command.toUpperCase()
    const ops = this.store.ops

    switch (cmd) {
      case 'PING':
        return 'PONG'
      case 'GET':
        return ops.get(args[0])
      case 'SET': {
        const key = args[0]
        const value = args[1]
        const opts: { nx?: boolean, px?: number, ex?: number } = {}
        for (let i = 2; i < args.length; i++) {
          const flag = args[i].toUpperCase()
          if (flag === 'NX') opts.nx = true
          else if (flag === 'PX') opts.px = Number(args[++i])
          else if (flag === 'EX') opts.ex = Number(args[++i])
        }
        return ops.set(key, value, opts)
      }
      case 'DEL':
      case 'UNLINK':
        return ops.del(...args)
      case 'EXISTS':
        return ops.exists(args[0])
      case 'INCR':
        return ops.incr(args[0])
      case 'EXPIRE':
        return ops.expire(args[0], Number(args[1]))
      case 'PEXPIRE':
        return ops.pexpire(args[0], Number(args[1]))
      case 'HGET':
        return ops.hget(args[0], args[1])
      case 'HSET':
      case 'HMSET':
        return ops.hset(args[0], ...args.slice(1))
      case 'HDEL':
        return ops.hdel(args[0], ...args.slice(1))
      case 'HINCRBY':
        return ops.hincrby(args[0], args[1], Number(args[2]))
      case 'HGETALL':
        return this.store.hgetall(args[0])
      case 'LPUSH':
        return ops.lpush(args[0], ...args.slice(1))
      case 'RPUSH':
        return ops.rpush(args[0], ...args.slice(1))
      case 'LPOP':
        return ops.lpop(args[0])
      case 'RPOP':
        return this.store.rpop(args[0])
      case 'LRANGE':
        return ops.lrange(args[0], Number(args[1]), Number(args[2]))
      case 'LREM':
        return ops.lrem(args[0], Number(args[1]), args[2])
      case 'LLEN':
        return this.store.llen(args[0])
      case 'LTRIM':
        return ops.ltrim(args[0], Number(args[1]), Number(args[2]))
      case 'LPOS':
        return ops.lpos(args[0], args[1])
      case 'SADD':
        return ops.sadd(args[0], ...args.slice(1))
      case 'SREM':
        return ops.srem(args[0], ...args.slice(1))
      case 'SMEMBERS':
        return ops.smembers(args[0])
      case 'SCARD':
        return ops.scard(args[0])
      case 'SISMEMBER':
        return this.store.sismember(args[0], args[1])
      case 'ZADD': {
        let added = 0
        for (let i = 1; i < args.length; i += 2) {
          added += ops.zadd(args[0], Number(args[i]), args[i + 1])
        }
        return added
      }
      case 'ZREM':
        return ops.zrem(args[0], ...args.slice(1))
      case 'ZSCORE':
        return ops.zscore(args[0], args[1])
      case 'ZCARD':
        return ops.zcard(args[0])
      case 'ZRANGE': {
        const withScores = args.some(a => a.toUpperCase() === 'WITHSCORES')
        return ops.zrange(args[0], Number(args[1]), Number(args[2]), withScores)
      }
      case 'ZRANGEBYSCORE': {
        const min = args[1] === '-inf' ? Number.NEGATIVE_INFINITY : Number(args[1])
        const max = args[2] === '+inf' || args[2] === 'inf' ? Number.POSITIVE_INFINITY : Number(args[2])
        const limitIdx = args.findIndex(a => a.toUpperCase() === 'LIMIT')
        const limit = limitIdx !== -1
          ? { offset: Number(args[limitIdx + 1]), count: Number(args[limitIdx + 2]) }
          : undefined
        return ops.zrangebyscore(args[0], min, max, limit)
      }
      case 'ZREMRANGEBYSCORE': {
        const min = args[1] === '-inf' ? Number.NEGATIVE_INFINITY : Number(args[1])
        const max = args[2] === '+inf' || args[2] === 'inf' ? Number.POSITIVE_INFINITY : Number(args[2])
        return ops.zremrangebyscore(args[0], min, max)
      }
      case 'KEYS':
        return this.store.keys(args[0] || '*')
      case 'SCAN': {
        const cursor = Number(args[0] || 0)
        let match: string | undefined
        let count = 100
        for (let i = 1; i < args.length; i++) {
          const flag = args[i].toUpperCase()
          if (flag === 'MATCH') match = args[++i]
          else if (flag === 'COUNT') count = Number(args[++i])
        }
        return this.store.scan(cursor, match, count)
      }
      default:
        throw new Error(`MemoryRedisClient: unsupported command "${command}"`)
    }
  }
}
