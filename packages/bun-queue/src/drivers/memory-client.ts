import type { LocalScriptExecutor } from '../commands/script-loader'
import type { ScriptName } from '../commands/scripts'
import type { SyncRedisOps } from './script-executor'
import { executeBundledScriptSync } from './script-executor'

type EntryType = 'string' | 'hash' | 'list' | 'set' | 'zset'

const INTEGER_RE = /^-?\d+$/

function compareBinary(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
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

interface ScoreBound {
  value: number
  exclusive: boolean
}

function parseScoreBoundArg(raw: string): ScoreBound {
  if (raw === '-inf') return { value: Number.NEGATIVE_INFINITY, exclusive: false }
  if (raw === '+inf' || raw === 'inf') return { value: Number.POSITIVE_INFINITY, exclusive: false }
  if (raw.startsWith('(')) {
    const value = Number(raw.slice(1))
    if (!Number.isFinite(value)) throw new Error('ERR min or max is not a float')
    return { value, exclusive: true }
  }
  const value = Number(raw)
  if (!Number.isFinite(value)) throw new Error('ERR min or max is not a float')
  return { value, exclusive: false }
}

function scoreInRange(score: number, min: ScoreBound, max: ScoreBound): boolean {
  if (min.exclusive ? score <= min.value : score < min.value) return false
  if (max.exclusive ? score >= max.value : score > max.value) return false
  return true
}

/**
 * Circular-buffer deque providing O(1) pushFront/pushBack/popFront/popBack
 * for Redis list operations.
 */
function invalidExpireError(): Error {
  return new Error('ERR invalid expire time in \'set\' command')
}

class CircularDeque {
  private buf: Array<string | undefined>
  private head = 0
  private tail = 0
  private count = 0

  constructor(initialCapacity = 16) {
    this.buf = Array.from({ length: initialCapacity })
  }

  get length(): number {
    return this.count
  }

  private grow(): void {
    const oldCap = this.buf.length
    const nextCap = oldCap * 2
    const next = Array.from<string | undefined>({ length: nextCap })
    for (let i = 0; i < this.count; i++) {
      next[i] = this.buf[(this.head + i) & (oldCap - 1)]
    }
    this.buf = next
    this.head = 0
    this.tail = this.count
  }

  pushFront(val: string): void {
    if (this.count === this.buf.length) this.grow()
    const mask = this.buf.length - 1
    this.head = (this.head - 1) & mask
    this.buf[this.head] = val
    this.count += 1
  }

  pushBack(val: string): void {
    if (this.count === this.buf.length) this.grow()
    const mask = this.buf.length - 1
    this.buf[this.tail] = val
    this.tail = (this.tail + 1) & mask
    this.count += 1
  }

  private maybeShrink(): void {
    const cap = this.buf.length
    if (cap > 64 && this.count <= (cap >>> 2)) {
      const nextCap = Math.max(16, cap >>> 1)
      const next = Array.from<string | undefined>({ length: nextCap })
      const mask = cap - 1
      for (let i = 0; i < this.count; i++) {
        next[i] = this.buf[(this.head + i) & mask]
      }
      this.buf = next
      this.head = 0
      this.tail = this.count & (nextCap - 1)
    }
  }

  popFront(): string | null {
    if (this.count === 0) return null
    const mask = this.buf.length - 1
    const val = this.buf[this.head]!
    this.buf[this.head] = undefined
    this.head = (this.head + 1) & mask
    this.count -= 1
    this.maybeShrink()
    return val
  }

  popBack(): string | null {
    if (this.count === 0) return null
    const mask = this.buf.length - 1
    this.tail = (this.tail - 1) & mask
    const val = this.buf[this.tail]!
    this.buf[this.tail] = undefined
    this.count -= 1
    this.maybeShrink()
    return val
  }

  at(index: number): string {
    const mask = this.buf.length - 1
    return this.buf[(this.head + index) & mask]!
  }

  slice(start: number, endInclusive: number): string[] {
    const len = this.count
    if (len === 0) return []
    let s = start < 0 ? len + start : start
    let e = endInclusive < 0 ? len + endInclusive : endInclusive
    if (s < 0) s = 0
    if (e >= len) e = len - 1
    if (s > e || s >= len) return []
    const out: string[] = Array.from({ length: e - s + 1 })
    const mask = this.buf.length - 1
    for (let i = s; i <= e; i++) {
      out[i - s] = this.buf[(this.head + i) & mask]!
    }
    return out
  }

  indexOf(target: string): number {
    const mask = this.buf.length - 1
    for (let i = 0; i < this.count; i++) {
      if (this.buf[(this.head + i) & mask] === target) return i
    }
    return -1
  }

  remove(count: number, target: string): number {
    if (this.count === 0) return 0
    const items = this.slice(0, this.count - 1)
    let removed = 0
    const kept: string[] = []
    if (count === 0) {
      for (let i = 0; i < items.length; i++) {
        if (items[i] === target) removed += 1
        else kept.push(items[i])
      }
    }
    else if (count > 0) {
      for (let i = 0; i < items.length; i++) {
        if (items[i] === target && removed < count) removed += 1
        else kept.push(items[i])
      }
    }
    else {
      const limit = -count
      const keepFlags = Array.from<boolean>({ length: items.length }).fill(true)
      for (let i = items.length - 1; i >= 0 && removed < limit; i--) {
        if (items[i] === target) {
          keepFlags[i] = false
          removed += 1
        }
      }
      for (let i = 0; i < items.length; i++) {
        if (keepFlags[i]) kept.push(items[i])
      }
    }
    if (removed > 0) {
      this.replaceAll(kept)
    }
    return removed
  }

  trim(start: number, stop: number): void {
    const kept = this.slice(start, stop)
    this.replaceAll(kept)
  }

  private replaceAll(items: string[]): void {
    let cap = 16
    while (cap < items.length) cap *= 2
    const next = Array.from<string | undefined>({ length: cap })
    for (let i = 0; i < items.length; i++) {
      next[i] = items[i]
    }
    this.buf = next
    this.head = 0
    this.tail = items.length & (cap - 1)
    this.count = items.length
  }
}

/**
 * Lazily-sorted Redis ZSET with binary lexicographical tie-breaking.
 * Repeated range/score queries with no intervening writes execute without re-sorting.
 */
class SortedSet {
  private readonly map = new Map<string, number>()
  private sortedCache: Array<[string, number]> | null = null

  get size(): number {
    return this.map.size
  }

  set(member: string, score: number): boolean {
    const existing = this.map.get(member)
    const isNew = existing === undefined
    if (existing !== score) {
      this.map.set(member, score)
      this.sortedCache = null
    }
    return isNew
  }

  delete(member: string): boolean {
    const deleted = this.map.delete(member)
    if (deleted) this.sortedCache = null
    return deleted
  }

  get(member: string): number | undefined {
    return this.map.get(member)
  }

  getSorted(): Array<[string, number]> {
    if (this.sortedCache === null) {
      this.sortedCache = Array.from(this.map.entries()).sort(
        (a, b) => (a[1] - b[1]) || compareBinary(a[0], b[0]),
      )
    }
    return this.sortedCache
  }

  rangeByScore(
    min: number | ScoreBound,
    max: number | ScoreBound,
    limit?: { offset: number, count: number },
  ): string[] {
    const minBound: ScoreBound = typeof min === 'number' ? { value: min, exclusive: false } : min
    const maxBound: ScoreBound = typeof max === 'number' ? { value: max, exclusive: false } : max
    const sorted = this.getSorted()
    const len = sorted.length
    if (len === 0) return []

    // Binary search lower bound for min
    let lo = 0
    let hi = len
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      const s = sorted[mid][1]
      if (minBound.exclusive ? s <= minBound.value : s < minBound.value) lo = mid + 1
      else hi = mid
    }

    const offset = limit ? Math.max(0, limit.offset) : 0
    // Redis: LIMIT offset count where count < 0 returns all matching elements from offset
    const maxItems = limit
      ? (limit.count < 0 ? len : Math.max(0, limit.count))
      : len
    if (limit && limit.count === 0) return []

    const out: string[] = []
    let skipped = 0
    for (let i = lo; i < len; i++) {
      const [member, score] = sorted[i]
      if (maxBound.exclusive ? score >= maxBound.value : score > maxBound.value) break
      if (skipped < offset) {
        skipped += 1
        continue
      }
      out.push(member)
      if (out.length >= maxItems) break
    }
    return out
  }

  countByScore(min: ScoreBound, max: ScoreBound): number {
    let count = 0
    for (const score of this.map.values()) {
      if (scoreInRange(score, min, max)) count += 1
    }
    return count
  }

  remRangeByScore(min: number | ScoreBound, max: number | ScoreBound): number {
    const minBound: ScoreBound = typeof min === 'number' ? { value: min, exclusive: false } : min
    const maxBound: ScoreBound = typeof max === 'number' ? { value: max, exclusive: false } : max
    let removed = 0
    for (const [member, score] of this.map.entries()) {
      if (scoreInRange(score, minBound, maxBound)) {
        this.map.delete(member)
        removed += 1
      }
    }
    if (removed > 0) this.sortedCache = null
    return removed
  }
}

interface StoreEntry {
  type: EntryType
  value: any
  expiresAt?: number
}

/**
 * High-performance in-memory Redis-compatible backing store with strict type checking,
 * O(1) list deque operations, lazily-sorted ZSETs, and active TTL reaping.
 */
export class MemoryStore {
  private readonly entries = new Map<string, StoreEntry>()
  private readonly expiringKeys = new Set<string>()
  private readonly scanCursors = new Map<string, string[]>()
  private nextScanCursorId = 1
  private writeCounter = 0

  clear(): void {
    this.entries.clear()
    this.expiringKeys.clear()
    this.scanCursors.clear()
  }

  private maybeReapExpired(): void {
    this.writeCounter += 1
    if ((this.writeCounter & 255) !== 0 || this.expiringKeys.size === 0) return
    const now = Date.now()
    const batchSize = Math.min(16, this.expiringKeys.size)
    // Round-robin rotation: checked live keys move to tail so head-of-set long TTLs never starve keys #17+
    for (let i = 0; i < batchSize; i++) {
      const k = this.expiringKeys.values().next().value
      if (k === undefined) break
      this.expiringKeys.delete(k)
      const entry = this.entries.get(k)
      if (!entry) continue
      if (entry.expiresAt !== undefined && now >= entry.expiresAt) {
        this.entries.delete(k)
      }
      else if (entry.expiresAt !== undefined) {
        this.expiringKeys.add(k)
      }
    }
  }

  private deleteKey(key: string): boolean {
    this.expiringKeys.delete(key)
    return this.entries.delete(key)
  }

  private getEntry(key: string): StoreEntry | undefined {
    const entry = this.entries.get(key)
    if (!entry) return undefined
    if (entry.expiresAt !== undefined && Date.now() >= entry.expiresAt) {
      this.deleteKey(key)
      return undefined
    }
    return entry
  }

  private requireType<T>(key: string, expected: EntryType, create: () => T): T {
    this.maybeReapExpired()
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
      (entry.type === 'list' && (entry.value as CircularDeque).length === 0)
      || (entry.type === 'set' && (entry.value as Set<string>).size === 0)
      || (entry.type === 'zset' && (entry.value as SortedSet).size === 0)
      || (entry.type === 'hash' && (entry.value as Map<string, string>).size === 0)
    ) {
      this.deleteKey(key)
    }
  }

  readonly ops: SyncRedisOps = {
    get: (key: string): string | null => {
      const val = this.readType<string>(key, 'string')
      return val ?? null
    },

    set: (key: string, value: string, opts?: { nx?: boolean, px?: number, ex?: number }): 'OK' | null => {
      this.maybeReapExpired()
      if (opts?.px !== undefined && (!Number.isFinite(opts.px) || opts.px <= 0)) {
        throw invalidExpireError()
      }
      if (opts?.ex !== undefined && (!Number.isFinite(opts.ex) || opts.ex <= 0)) {
        throw invalidExpireError()
      }
      if (opts?.nx && this.getEntry(key) !== undefined) {
        return null
      }
      const expiresAt = opts?.px !== undefined
        ? Date.now() + opts.px
        : opts?.ex !== undefined
          ? Date.now() + opts.ex * 1000
          : undefined
      this.entries.set(key, { type: 'string', value: String(value), expiresAt })
      if (expiresAt !== undefined) this.expiringKeys.add(key)
      else this.expiringKeys.delete(key)
      return 'OK'
    },

    del: (...keys: string[]): number => {
      let deleted = 0
      for (const k of keys) {
        if (this.deleteKey(k)) deleted += 1
      }
      return deleted
    },

    exists: (key: string): number => (this.getEntry(key) !== undefined ? 1 : 0),

    type: key => this.getEntry(key)?.type ?? 'none',

    incr: (key: string): number => {
      this.maybeReapExpired()
      const current = this.readType<string>(key, 'string')
      const entry = this.entries.get(key)
      let num = 0
      if (current !== undefined) {
        if (!INTEGER_RE.test(current)) {
          throw new Error('ERR value is not an integer or out of range')
        }
        num = Number(current)
        if (!Number.isSafeInteger(num)) {
          throw new Error('ERR value is not an integer or out of range')
        }
      }
      const next = num + 1
      if (!Number.isSafeInteger(next)) {
        throw new Error('ERR increment or decrement would overflow')
      }
      this.entries.set(key, { type: 'string', value: String(next), expiresAt: entry?.expiresAt })
      return next
    },

    expire: (key: string, seconds: number): number => {
      const entry = this.getEntry(key)
      if (!entry) return 0
      if (seconds <= 0) {
        this.deleteKey(key)
        return 1
      }
      entry.expiresAt = Date.now() + seconds * 1000
      this.expiringKeys.add(key)
      return 1
    },

    pexpire: (key: string, ms: number): number => {
      const entry = this.getEntry(key)
      if (!entry) return 0
      if (ms <= 0) {
        this.deleteKey(key)
        return 1
      }
      entry.expiresAt = Date.now() + ms
      this.expiringKeys.add(key)
      return 1
    },

    pttl: (key: string): number => {
      const entry = this.getEntry(key)
      if (!entry) return -2
      return entry.expiresAt === undefined ? -1 : Math.max(0, entry.expiresAt - Date.now())
    },

    hget: (key: string, field: string): string | null => {
      const map = this.readType<Map<string, string>>(key, 'hash')
      return map?.get(field) ?? null
    },

    hgetall: (key: string): Record<string, string> => this.hgetall(key),

    hexists: (key: string, field: string): number => {
      const map = this.readType<Map<string, string>>(key, 'hash')
      return map?.has(field) ? 1 : 0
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
      let num = 0
      if (current !== undefined) {
        if (!INTEGER_RE.test(current)) {
          throw new Error('ERR hash value is not an integer')
        }
        num = Number(current)
        if (!Number.isSafeInteger(num)) {
          throw new Error('ERR hash value is not an integer')
        }
      }
      const next = num + increment
      if (!Number.isSafeInteger(next)) {
        throw new Error('ERR increment or decrement would overflow')
      }
      map.set(field, String(next))
      return next
    },

    lpush: (key: string, ...values: string[]): number => {
      const list = this.requireType<CircularDeque>(key, 'list', () => new CircularDeque())
      for (const v of values) {
        list.pushFront(String(v))
      }
      return list.length
    },

    rpush: (key: string, ...values: string[]): number => {
      const list = this.requireType<CircularDeque>(key, 'list', () => new CircularDeque())
      for (const v of values) {
        list.pushBack(String(v))
      }
      return list.length
    },

    lpop: (key: string): string | null => {
      const list = this.readType<CircularDeque>(key, 'list')
      if (!list || list.length === 0) return null
      const val = list.popFront()!
      const entry = this.entries.get(key)
      if (entry) this.pruneIfEmpty(key, entry)
      return val
    },

    lrange: (key: string, start: number, stop: number): string[] => {
      const list = this.readType<CircularDeque>(key, 'list')
      if (!list || list.length === 0) return []
      return list.slice(start, stop)
    },

    lrem: (key: string, count: number, value: string): number => {
      const list = this.readType<CircularDeque>(key, 'list')
      if (!list) return 0
      const removed = list.remove(count, String(value))
      const entry = this.entries.get(key)
      if (entry) this.pruneIfEmpty(key, entry)
      return removed
    },

    ltrim: (key: string, start: number, stop: number): 'OK' => {
      const list = this.readType<CircularDeque>(key, 'list')
      if (!list) return 'OK'
      list.trim(start, stop)
      const entry = this.entries.get(key)
      if (entry) this.pruneIfEmpty(key, entry)
      return 'OK'
    },

    lpos: (key: string, value: string): number | null => {
      const list = this.readType<CircularDeque>(key, 'list')
      if (!list) return null
      const idx = list.indexOf(String(value))
      return idx === -1 ? null : idx
    },

    llen: (key: string): number => {
      const list = this.readType<CircularDeque>(key, 'list')
      return list ? list.length : 0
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

    sismember: (key: string, member: string): number => this.sismember(key, member),

    scard: (key: string): number => {
      const set = this.readType<Set<string>>(key, 'set')
      return set ? set.size : 0
    },

    zadd: (key: string, score: number, member: string): number => {
      const zset = this.requireType<SortedSet>(key, 'zset', () => new SortedSet())
      return zset.set(String(member), score) ? 1 : 0
    },

    zrem: (key: string, ...members: string[]): number => {
      const zset = this.readType<SortedSet>(key, 'zset')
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
      const zset = this.readType<SortedSet>(key, 'zset')
      if (!zset) return null
      const score = zset.get(String(member))
      return score === undefined ? null : String(score)
    },

    zcard: (key: string): number => {
      const zset = this.readType<SortedSet>(key, 'zset')
      return zset ? zset.size : 0
    },

    zrange: (key: string, start: number, stop: number, withScores = false): string[] => {
      const zset = this.readType<SortedSet>(key, 'zset')
      if (!zset || zset.size === 0) return []
      const sorted = zset.getSorted()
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
      const zset = this.readType<SortedSet>(key, 'zset')
      if (!zset || zset.size === 0) return []
      return zset.rangeByScore(min, max, limit)
    },

    zremrangebyscore: (key: string, min: number, max: number): number => {
      const zset = this.readType<SortedSet>(key, 'zset')
      if (!zset) return 0
      const removed = zset.remRangeByScore(min, max)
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
    const list = this.readType<CircularDeque>(key, 'list')
    return list ? list.length : 0
  }

  rpop(key: string): string | null {
    const list = this.readType<CircularDeque>(key, 'list')
    if (!list || list.length === 0) return null
    const val = list.popBack()!
    const entry = this.entries.get(key)
    if (entry) this.pruneIfEmpty(key, entry)
    return val
  }

  sismember(key: string, member: string): number {
    const set = this.readType<Set<string>>(key, 'set')
    return set?.has(String(member)) ? 1 : 0
  }

  keys(pattern: string): string[] {
    const re = pattern === '*' ? null : globToRegExp(pattern)
    const now = Date.now()
    const matched: string[] = []
    for (const [k, entry] of this.entries.entries()) {
      if (entry.expiresAt !== undefined && now >= entry.expiresAt) {
        this.deleteKey(k)
        continue
      }
      if (!re || re.test(k)) matched.push(k)
    }
    return matched
  }

  hmget(key: string, fields: string[]): Array<string | null> {
    const map = this.readType<Map<string, string>>(key, 'hash')
    return fields.map(f => map?.get(f) ?? null)
  }

  mget(keys: string[]): Array<string | null> {
    return keys.map(k => this.ops.get(k))
  }

  zaddWithFlags(
    key: string,
    pairs: Array<[number, string]>,
    flags: { nx?: boolean, xx?: boolean, gt?: boolean, lt?: boolean, ch?: boolean },
  ): number {
    if (flags.xx && this.getEntry(key) === undefined) return 0
    const zset = this.requireType<SortedSet>(key, 'zset', () => new SortedSet())
    let count = 0
    for (const [score, member] of pairs) {
      const m = String(member)
      const existing = zset.get(m)
      if (flags.nx && existing !== undefined) continue
      if (flags.xx && existing === undefined) continue
      if (existing !== undefined) {
        if (flags.gt && score <= existing) continue
        if (flags.lt && score >= existing) continue
      }
      const isNew = zset.set(m, score)
      if (isNew) count += 1
      else if (flags.ch && existing !== score) count += 1
    }
    const entry = this.entries.get(key)
    if (entry) this.pruneIfEmpty(key, entry)
    return count
  }

  zcount(key: string, min: ScoreBound, max: ScoreBound): number {
    const zset = this.readType<SortedSet>(key, 'zset')
    return zset ? zset.countByScore(min, max) : 0
  }

  zrangebyscoreBounds(
    key: string,
    min: ScoreBound,
    max: ScoreBound,
    limit?: { offset: number, count: number },
  ): string[] {
    const zset = this.readType<SortedSet>(key, 'zset')
    if (!zset || zset.size === 0) return []
    return zset.rangeByScore(min, max, limit)
  }

  zremrangebyscoreBounds(key: string, min: ScoreBound, max: ScoreBound): number {
    const zset = this.readType<SortedSet>(key, 'zset')
    if (!zset) return 0
    const removed = zset.remRangeByScore(min, max)
    const entry = this.entries.get(key)
    if (entry) this.pruneIfEmpty(key, entry)
    return removed
  }

  scan(cursor: string | number, pattern?: string, count = 100): [string, string[]] {
    const re = !pattern || pattern === '*' ? null : globToRegExp(pattern)
    const now = Date.now()
    const pageSize = Number.isFinite(count) && count > 0 ? Math.floor(count) : 100
    const cursorKey = String(cursor || '0')

    let remaining: string[]
    if (cursorKey === '0') {
      remaining = Array.from(this.entries.keys())
    }
    else {
      const stored = this.scanCursors.get(cursorKey)
      this.scanCursors.delete(cursorKey)
      if (!stored) return ['0', []]
      remaining = stored
    }

    const matched: string[] = []
    let idx = 0
    let scanned = 0
    while (idx < remaining.length && scanned < pageSize) {
      const k = remaining[idx++]
      scanned += 1
      const entry = this.entries.get(k)
      if (!entry) continue
      if (entry.expiresAt !== undefined && now >= entry.expiresAt) {
        this.deleteKey(k)
        continue
      }
      if (!re || re.test(k)) matched.push(k)
    }

    if (idx >= remaining.length) {
      return ['0', matched]
    }

    const nextId = String(this.nextScanCursorId++)
    if (this.scanCursors.size >= 128) {
      const oldest = this.scanCursors.keys().next().value
      if (oldest) this.scanCursors.delete(oldest)
    }
    this.scanCursors.set(nextId, remaining.slice(idx))
    return [nextId, matched]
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
      case 'MGET':
        return this.store.mget(args)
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
      case 'EXISTS': {
        let count = 0
        for (const k of args) count += ops.exists(k)
        return count
      }
      case 'INCR':
        return ops.incr(args[0])
      case 'EXPIRE':
        return ops.expire(args[0], Number(args[1]))
      case 'PEXPIRE':
        return ops.pexpire(args[0], Number(args[1]))
      case 'PTTL':
        return ops.pttl(args[0])
      case 'HGET':
        return ops.hget(args[0], args[1])
      case 'HMGET':
        return this.store.hmget(args[0], args.slice(1))
      case 'HEXISTS':
        return ops.hexists(args[0], args[1])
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
        const flags: { nx?: boolean, xx?: boolean, gt?: boolean, lt?: boolean, ch?: boolean } = {}
        let i = 1
        while (i < args.length) {
          const upper = args[i].toUpperCase()
          if (upper === 'NX') { flags.nx = true; i += 1 }
          else if (upper === 'XX') { flags.xx = true; i += 1 }
          else if (upper === 'GT') { flags.gt = true; i += 1 }
          else if (upper === 'LT') { flags.lt = true; i += 1 }
          else if (upper === 'CH') { flags.ch = true; i += 1 }
          else break
        }
        const pairs: Array<[number, string]> = []
        for (; i + 1 < args.length; i += 2) {
          pairs.push([Number(args[i]), args[i + 1]])
        }
        return this.store.zaddWithFlags(args[0], pairs, flags)
      }
      case 'ZCOUNT': {
        return this.store.zcount(args[0], parseScoreBoundArg(args[1]), parseScoreBoundArg(args[2]))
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
        const min = parseScoreBoundArg(args[1])
        const max = parseScoreBoundArg(args[2])
        const limitIdx = args.findIndex(a => a.toUpperCase() === 'LIMIT')
        const limit = limitIdx !== -1
          ? { offset: Number(args[limitIdx + 1]), count: Number(args[limitIdx + 2]) }
          : undefined
        return this.store.zrangebyscoreBounds(args[0], min, max, limit)
      }
      case 'ZREMRANGEBYSCORE': {
        const min = parseScoreBoundArg(args[1])
        const max = parseScoreBoundArg(args[2])
        return this.store.zremrangebyscoreBounds(args[0], min, max)
      }
      case 'KEYS':
        return this.store.keys(args[0] || '*')
      case 'SCAN': {
        const cursor = args[0] || '0'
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
