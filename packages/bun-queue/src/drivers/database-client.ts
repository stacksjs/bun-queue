import type { Statement } from 'bun:sqlite'
import type { LocalScriptExecutor } from '../commands/script-loader'
import type { ScriptName } from '../commands/scripts'
import type { SyncRedisOps } from './script-executor'
import { Database } from 'bun:sqlite'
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

function invalidExpireError(): Error {
  return new Error('ERR invalid expire time in \'set\' command')
}

function sanitizeTablePrefix(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9_]/g, '_')
  if (!cleaned || /^\d/.test(cleaned)) {
    throw new Error(`Invalid SQLite table name: "${name}"`)
  }
  return cleaned
}

function toNullProto<T extends Record<string, any>>(obj: T): T {
  const out = Object.create(null) as T
  for (const [k, v] of Object.entries(obj)) {
    out[k as keyof T] = v
  }
  return out
}

interface KvRow {
  t: EntryType
  v: string
  expires_at: number | null
}

/**
 * ACID SQLite-backed RedisClient-compatible driver using `bun:sqlite`.
 * Uses cached prepared statements, `busy_timeout`, WAL mode, `BEGIN IMMEDIATE`
 * transactions, and prototype-safe JSON decoding.
 */
export class DatabaseRedisClient implements LocalScriptExecutor {
  connected = true
  private readonly db: Database
  private readonly table: string
  private readonly ownsDb: boolean
  private readonly stmtGet: Statement<KvRow, [string]>
  private readonly stmtPut: Statement<unknown, [string, EntryType, string, number | null]>
  private readonly stmtDel: Statement<unknown, [string]>
  private readonly stmtUpdateExp: Statement<unknown, [number, string]>
  private readonly stmtAllKeys: Statement<{ k: string, expires_at: number | null }, []>
  private readonly stmtScanAfter: Statement<{ k: string, expires_at: number | null }, [string, number]>
  private readonly stmtScanFirst: Statement<{ k: string, expires_at: number | null }, [number]>
  private readonly stmtPurgeExpired: Statement<unknown, [number]>
  private readonly runTxImmediate: <T>(fn: () => T) => T
  private readonly scanCursors = new Map<string, string>()
  private nextScanCursorId = 1
  private writeCounter = 0

  constructor(options: { path?: string, table?: string, db?: Database } = {}) {
    this.table = sanitizeTablePrefix(options.table || 'bun_queue_kv')
    if (options.db) {
      this.db = options.db
      this.ownsDb = false
    }
    else {
      this.db = new Database(options.path || ':memory:')
      this.ownsDb = true
      if (options.path && options.path !== ':memory:') {
        this.db.run('PRAGMA journal_mode = WAL;')
        this.db.run('PRAGMA synchronous = NORMAL;')
      }
    }

    this.db.run('PRAGMA busy_timeout = 5000;')

    this.db.run(`
      CREATE TABLE IF NOT EXISTS ${this.table} (
        k TEXT PRIMARY KEY,
        t TEXT NOT NULL,
        v TEXT NOT NULL,
        expires_at INTEGER
      )
    `)
    this.db.run(`
      CREATE INDEX IF NOT EXISTS idx_${this.table}_expires
      ON ${this.table}(expires_at) WHERE expires_at IS NOT NULL
    `)

    this.stmtGet = this.db.prepare<KvRow, [string]>(
      `SELECT t, v, expires_at FROM ${this.table} WHERE k = ?`,
    )
    this.stmtPut = this.db.prepare<unknown, [string, EntryType, string, number | null]>(
      `INSERT INTO ${this.table} (k, t, v, expires_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(k) DO UPDATE SET t = excluded.t, v = excluded.v, expires_at = excluded.expires_at`,
    )
    this.stmtDel = this.db.prepare<unknown, [string]>(
      `DELETE FROM ${this.table} WHERE k = ?`,
    )
    this.stmtUpdateExp = this.db.prepare<unknown, [number, string]>(
      `UPDATE ${this.table} SET expires_at = ? WHERE k = ?`,
    )
    this.stmtAllKeys = this.db.prepare<{ k: string, expires_at: number | null }, []>(
      `SELECT k, expires_at FROM ${this.table}`,
    )
    this.stmtScanAfter = this.db.prepare<{ k: string, expires_at: number | null }, [string, number]>(
      `SELECT k, expires_at FROM ${this.table} WHERE k > ? ORDER BY k LIMIT ?`,
    )
    this.stmtScanFirst = this.db.prepare<{ k: string, expires_at: number | null }, [number]>(
      `SELECT k, expires_at FROM ${this.table} ORDER BY k LIMIT ?`,
    )
    this.stmtPurgeExpired = this.db.prepare<unknown, [number]>(
      `DELETE FROM ${this.table} WHERE expires_at IS NOT NULL AND expires_at <= ?`,
    )

    const tx = this.db.transaction((fn: () => any) => fn())
    this.runTxImmediate = <T>(fn: () => T): T => tx.immediate(fn) as T
  }

  getDatabase(): Database {
    return this.db
  }

  close(): void {
    this.connected = false
    if (this.ownsDb) {
      this.db.close()
    }
  }

  private maybePurgeExpired(): void {
    this.writeCounter += 1
    if ((this.writeCounter & 255) === 0) {
      this.stmtPurgeExpired.run(Date.now())
    }
  }

  private getRow(key: string, readOnly = false): KvRow | null {
    const row = this.stmtGet.get(key)
    if (!row) return null
    if (row.expires_at !== null && Date.now() >= row.expires_at) {
      if (!readOnly) {
        this.stmtDel.run(key)
      }
      return null
    }
    return row
  }

  private putRow(key: string, type: EntryType, value: unknown, expiresAt: number | null = null): void {
    this.maybePurgeExpired()
    const serialized = type === 'string' ? String(value) : JSON.stringify(value)
    this.stmtPut.run(key, type, serialized, expiresAt)
  }

  private deleteRow(key: string): number {
    const res = this.stmtDel.run(key)
    return res.changes
  }

  private readParsed<T>(key: string, expected: EntryType, readOnly = false): { value: T, expiresAt: number | null } | null {
    const row = this.getRow(key, readOnly)
    if (!row) return null
    if (row.t !== expected) throw wrongTypeError()
    let value: T
    if (expected === 'string') {
      value = row.v as unknown as T
    }
    else if (expected === 'hash' || expected === 'zset') {
      value = toNullProto(JSON.parse(row.v)) as T
    }
    else {
      value = JSON.parse(row.v) as T
    }
    return { value, expiresAt: row.expires_at }
  }

  private readonly ops: SyncRedisOps = {
    get: (key: string): string | null => {
      const parsed = this.readParsed<string>(key, 'string', true)
      return parsed ? parsed.value : null
    },

    set: (key: string, value: string, opts?: { nx?: boolean, px?: number, ex?: number }): 'OK' | null => {
      if (opts?.px !== undefined && (!Number.isFinite(opts.px) || opts.px <= 0)) {
        throw invalidExpireError()
      }
      if (opts?.ex !== undefined && (!Number.isFinite(opts.ex) || opts.ex <= 0)) {
        throw invalidExpireError()
      }
      if (opts?.nx && this.getRow(key) !== null) return null
      const expiresAt = opts?.px !== undefined
        ? Date.now() + opts.px
        : opts?.ex !== undefined
          ? Date.now() + opts.ex * 1000
          : null
      this.putRow(key, 'string', String(value), expiresAt)
      return 'OK'
    },

    del: (...keys: string[]): number => {
      let deleted = 0
      for (const k of keys) deleted += this.deleteRow(k)
      return deleted
    },

    exists: (key: string): number => (this.getRow(key, true) !== null ? 1 : 0),

    type: key => this.getRow(key, true)?.t ?? 'none',

    incr: (key: string): number => {
      const parsed = this.readParsed<string>(key, 'string')
      let num = 0
      if (parsed) {
        if (!INTEGER_RE.test(parsed.value)) {
          throw new Error('ERR value is not an integer or out of range')
        }
        num = Number(parsed.value)
        if (!Number.isSafeInteger(num)) {
          throw new Error('ERR value is not an integer or out of range')
        }
      }
      const next = num + 1
      if (!Number.isSafeInteger(next)) {
        throw new Error('ERR increment or decrement would overflow')
      }
      this.putRow(key, 'string', String(next), parsed?.expiresAt ?? null)
      return next
    },

    expire: (key: string, seconds: number): number => {
      const row = this.getRow(key)
      if (!row) return 0
      if (seconds <= 0) {
        this.deleteRow(key)
        return 1
      }
      this.stmtUpdateExp.run(Date.now() + seconds * 1000, key)
      return 1
    },

    pexpire: (key: string, ms: number): number => {
      const row = this.getRow(key)
      if (!row) return 0
      if (ms <= 0) {
        this.deleteRow(key)
        return 1
      }
      this.stmtUpdateExp.run(Date.now() + ms, key)
      return 1
    },

    pttl: (key: string): number => {
      const row = this.getRow(key, true)
      if (!row) return -2
      return row.expires_at === null ? -1 : Math.max(0, row.expires_at - Date.now())
    },

    hget: (key: string, field: string): string | null => {
      const parsed = this.readParsed<Record<string, string>>(key, 'hash', true)
      if (!parsed || !Object.hasOwn(parsed.value, field)) return null
      return parsed.value[field]
    },

    hgetall: (key: string): Record<string, string> => {
      const parsed = this.readParsed<Record<string, string>>(key, 'hash', true)
      return parsed ? { ...parsed.value } : {}
    },

    hexists: (key: string, field: string): number => {
      const parsed = this.readParsed<Record<string, string>>(key, 'hash', true)
      return parsed && Object.hasOwn(parsed.value, field) ? 1 : 0
    },

    hset: (key: string, ...fieldValues: string[]): number => {
      const parsed = this.readParsed<Record<string, string>>(key, 'hash')
      const obj = parsed ? parsed.value : (Object.create(null) as Record<string, string>)
      let added = 0
      for (let i = 0; i < fieldValues.length; i += 2) {
        const field = String(fieldValues[i])
        const value = String(fieldValues[i + 1] ?? '')
        if (!Object.hasOwn(obj, field)) added += 1
        obj[field] = value
      }
      this.putRow(key, 'hash', obj, parsed?.expiresAt ?? null)
      return added
    },

    hdel: (key: string, ...fields: string[]): number => {
      const parsed = this.readParsed<Record<string, string>>(key, 'hash')
      if (!parsed) return 0
      let deleted = 0
      for (const f of fields) {
        if (Object.hasOwn(parsed.value, f)) {
          delete parsed.value[f]
          deleted += 1
        }
      }
      if (deleted === 0) return 0
      if (Object.keys(parsed.value).length === 0) this.deleteRow(key)
      else this.putRow(key, 'hash', parsed.value, parsed.expiresAt)
      return deleted
    },

    hincrby: (key: string, field: string, increment: number): number => {
      const parsed = this.readParsed<Record<string, string>>(key, 'hash')
      const obj = parsed ? parsed.value : (Object.create(null) as Record<string, string>)
      let num = 0
      if (Object.hasOwn(obj, field)) {
        const raw = obj[field]
        if (!INTEGER_RE.test(raw)) {
          throw new Error('ERR hash value is not an integer')
        }
        num = Number(raw)
        if (!Number.isSafeInteger(num)) {
          throw new Error('ERR hash value is not an integer')
        }
      }
      const next = num + increment
      if (!Number.isSafeInteger(next)) {
        throw new Error('ERR increment or decrement would overflow')
      }
      obj[field] = String(next)
      this.putRow(key, 'hash', obj, parsed?.expiresAt ?? null)
      return next
    },

    lpush: (key: string, ...values: string[]): number => {
      const parsed = this.readParsed<string[]>(key, 'list')
      const list = parsed ? parsed.value : []
      for (const v of values) list.unshift(String(v))
      this.putRow(key, 'list', list, parsed?.expiresAt ?? null)
      return list.length
    },

    rpush: (key: string, ...values: string[]): number => {
      const parsed = this.readParsed<string[]>(key, 'list')
      const list = parsed ? parsed.value : []
      for (const v of values) list.push(String(v))
      this.putRow(key, 'list', list, parsed?.expiresAt ?? null)
      return list.length
    },

    lpop: (key: string): string | null => {
      const parsed = this.readParsed<string[]>(key, 'list')
      if (!parsed || parsed.value.length === 0) return null
      const val = parsed.value.shift()!
      if (parsed.value.length === 0) this.deleteRow(key)
      else this.putRow(key, 'list', parsed.value, parsed.expiresAt)
      return val
    },

    lrange: (key: string, start: number, stop: number): string[] => {
      const parsed = this.readParsed<string[]>(key, 'list', true)
      if (!parsed || parsed.value.length === 0) return []
      const list = parsed.value
      const len = list.length
      let s = start < 0 ? len + start : start
      let e = stop < 0 ? len + stop : stop
      if (s < 0) s = 0
      if (e >= len) e = len - 1
      if (s > e || s >= len) return []
      return list.slice(s, e + 1)
    },

    lrem: (key: string, count: number, value: string): number => {
      const parsed = this.readParsed<string[]>(key, 'list')
      if (!parsed) return 0
      const list = parsed.value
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
      if (removed === 0) return 0
      if (list.length === 0) this.deleteRow(key)
      else this.putRow(key, 'list', list, parsed.expiresAt)
      return removed
    },

    ltrim: (key: string, start: number, stop: number): 'OK' => {
      const parsed = this.readParsed<string[]>(key, 'list')
      if (!parsed) return 'OK'
      const list = parsed.value
      const len = list.length
      let s = start < 0 ? len + start : start
      let e = stop < 0 ? len + stop : stop
      if (s < 0) s = 0
      if (e >= len) e = len - 1
      if (s > e || s >= len) {
        this.deleteRow(key)
        return 'OK'
      }
      const sliced = list.slice(s, e + 1)
      if (sliced.length === 0) this.deleteRow(key)
      else this.putRow(key, 'list', sliced, parsed.expiresAt)
      return 'OK'
    },

    lpos: (key: string, value: string): number | null => {
      const parsed = this.readParsed<string[]>(key, 'list', true)
      if (!parsed) return null
      const idx = parsed.value.indexOf(String(value))
      return idx === -1 ? null : idx
    },

    llen: (key: string): number => {
      const parsed = this.readParsed<string[]>(key, 'list', true)
      return parsed ? parsed.value.length : 0
    },

    sadd: (key: string, ...members: string[]): number => {
      const parsed = this.readParsed<string[]>(key, 'set')
      const set = new Set<string>(parsed ? parsed.value : [])
      let added = 0
      for (const m of members) {
        const s = String(m)
        if (!set.has(s)) {
          set.add(s)
          added += 1
        }
      }
      if (added > 0 || !parsed) {
        this.putRow(key, 'set', Array.from(set), parsed?.expiresAt ?? null)
      }
      return added
    },

    srem: (key: string, ...members: string[]): number => {
      const parsed = this.readParsed<string[]>(key, 'set')
      if (!parsed) return 0
      const set = new Set<string>(parsed.value)
      let removed = 0
      for (const m of members) {
        if (set.delete(String(m))) removed += 1
      }
      if (removed === 0) return 0
      if (set.size === 0) this.deleteRow(key)
      else this.putRow(key, 'set', Array.from(set), parsed.expiresAt)
      return removed
    },

    smembers: (key: string): string[] => {
      const parsed = this.readParsed<string[]>(key, 'set', true)
      return parsed ? [...parsed.value] : []
    },

    sismember: (key: string, member: string): number => {
      const parsed = this.readParsed<string[]>(key, 'set', true)
      return parsed?.value.includes(String(member)) ? 1 : 0
    },

    scard: (key: string): number => {
      const parsed = this.readParsed<string[]>(key, 'set', true)
      return parsed ? parsed.value.length : 0
    },

    zadd: (key: string, score: number, member: string): number => {
      const parsed = this.readParsed<Record<string, number>>(key, 'zset')
      const map = parsed ? parsed.value : (Object.create(null) as Record<string, number>)
      const m = String(member)
      const isNew = !Object.hasOwn(map, m)
      if (!isNew && map[m] === score) return 0
      map[m] = score
      this.putRow(key, 'zset', map, parsed?.expiresAt ?? null)
      return isNew ? 1 : 0
    },

    zrem: (key: string, ...members: string[]): number => {
      const parsed = this.readParsed<Record<string, number>>(key, 'zset')
      if (!parsed) return 0
      let removed = 0
      for (const m of members) {
        const s = String(m)
        if (Object.hasOwn(parsed.value, s)) {
          delete parsed.value[s]
          removed += 1
        }
      }
      if (removed === 0) return 0
      if (Object.keys(parsed.value).length === 0) this.deleteRow(key)
      else this.putRow(key, 'zset', parsed.value, parsed.expiresAt)
      return removed
    },

    zscore: (key: string, member: string): string | null => {
      const parsed = this.readParsed<Record<string, number>>(key, 'zset', true)
      if (!parsed) return null
      const m = String(member)
      if (!Object.hasOwn(parsed.value, m)) return null
      return String(parsed.value[m])
    },

    zcard: (key: string): number => {
      const parsed = this.readParsed<Record<string, number>>(key, 'zset', true)
      return parsed ? Object.keys(parsed.value).length : 0
    },

    zrange: (key: string, start: number, stop: number, withScores = false): string[] => {
      const parsed = this.readParsed<Record<string, number>>(key, 'zset', true)
      if (!parsed) return []
      const sorted = Object.entries(parsed.value).sort((a, b) => (a[1] - b[1]) || compareBinary(a[0], b[0]))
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
      return this.zrangebyscoreBounds(key, { value: min, exclusive: false }, { value: max, exclusive: false }, limit)
    },

    zremrangebyscore: (key: string, min: number, max: number): number => {
      return this.zremrangebyscoreBounds(key, { value: min, exclusive: false }, { value: max, exclusive: false })
    },
  }

  private zaddBatch(
    key: string,
    pairs: Array<[number, string]>,
    flags: { nx?: boolean, xx?: boolean, gt?: boolean, lt?: boolean, ch?: boolean },
  ): number {
    const parsed = this.readParsed<Record<string, number>>(key, 'zset')
    if (flags.xx && !parsed) return 0
    const map = parsed ? parsed.value : (Object.create(null) as Record<string, number>)
    let count = 0
    let dirty = false
    for (const [score, member] of pairs) {
      const m = String(member)
      const exists = Object.hasOwn(map, m)
      const existing = exists ? map[m] : undefined
      if (flags.nx && exists) continue
      if (flags.xx && !exists) continue
      if (exists && existing !== undefined) {
        if (flags.gt && score <= existing) continue
        if (flags.lt && score >= existing) continue
      }
      if (!exists) {
        map[m] = score
        count += 1
        dirty = true
      }
      else if (existing !== score) {
        map[m] = score
        if (flags.ch) count += 1
        dirty = true
      }
    }
    if (dirty && Object.keys(map).length > 0) {
      this.putRow(key, 'zset', map, parsed?.expiresAt ?? null)
    }
    return count
  }

  private zcountBounds(key: string, min: ScoreBound, max: ScoreBound): number {
    const parsed = this.readParsed<Record<string, number>>(key, 'zset', true)
    if (!parsed) return 0
    let count = 0
    for (const score of Object.values(parsed.value)) {
      if (scoreInRange(score, min, max)) count += 1
    }
    return count
  }

  private zrangebyscoreBounds(
    key: string,
    min: ScoreBound,
    max: ScoreBound,
    limit?: { offset: number, count: number },
  ): string[] {
    const parsed = this.readParsed<Record<string, number>>(key, 'zset', true)
    if (!parsed) return []
    const matched = Object.entries(parsed.value)
      .filter(([, score]) => scoreInRange(score, min, max))
      .sort((a, b) => (a[1] - b[1]) || compareBinary(a[0], b[0]))
      .map(([member]) => member)
    if (!limit) return matched
    const offset = Math.max(0, limit.offset)
    if (limit.count < 0) return matched.slice(offset)
    return matched.slice(offset, offset + Math.max(0, limit.count))
  }

  private zremrangebyscoreBounds(key: string, min: ScoreBound, max: ScoreBound): number {
    const parsed = this.readParsed<Record<string, number>>(key, 'zset')
    if (!parsed) return 0
    let removed = 0
    for (const [member, score] of Object.entries(parsed.value)) {
      if (scoreInRange(score, min, max)) {
        delete parsed.value[member]
        removed += 1
      }
    }
    if (removed === 0) return 0
    if (Object.keys(parsed.value).length === 0) this.deleteRow(key)
    else this.putRow(key, 'zset', parsed.value, parsed.expiresAt)
    return removed
  }

  async get(key: string): Promise<string | null> {
    return this.ops.get(key)
  }

  async set(key: string, value: string): Promise<'OK'> {
    return this.runTxImmediate(() => this.ops.set(key, value) as 'OK')
  }

  async del(...keys: string[]): Promise<number> {
    return this.runTxImmediate(() => this.ops.del(...keys))
  }

  async exists(key: string): Promise<boolean> {
    return this.ops.exists(key) === 1
  }

  async incr(key: string): Promise<number> {
    return this.runTxImmediate(() => this.ops.incr(key))
  }

  async expire(key: string, seconds: number): Promise<number> {
    return this.runTxImmediate(() => this.ops.expire(key, seconds))
  }

  async hgetall(key: string): Promise<Record<string, string>> {
    return this.ops.hgetall(key)
  }

  async keys(pattern: string): Promise<string[]> {
    const re = pattern === '*' ? null : globToRegExp(pattern)
    const now = Date.now()
    const rows = this.stmtAllKeys.all()
    const out: string[] = []
    for (const row of rows) {
      if (row.expires_at !== null && now >= row.expires_at) {
        continue
      }
      if (!re || re.test(row.k)) out.push(row.k)
    }
    return out
  }

  async execBundledScript(name: ScriptName, keys: string[], args: string[]): Promise<any> {
    return this.runTxImmediate(() => executeBundledScriptSync(this.ops, name, keys, args))
  }

  async send(command: string, args: string[] = []): Promise<any> {
    const cmd = command.toUpperCase()
    const ops = this.ops

    switch (cmd) {
      case 'PING':
        return 'PONG'
      case 'GET':
        return ops.get(args[0])
      case 'MGET':
        return args.map(k => ops.get(k))
      case 'SET': {
        const opts: { nx?: boolean, px?: number, ex?: number } = {}
        for (let i = 2; i < args.length; i++) {
          const flag = args[i].toUpperCase()
          if (flag === 'NX') opts.nx = true
          else if (flag === 'PX') opts.px = Number(args[++i])
          else if (flag === 'EX') opts.ex = Number(args[++i])
        }
        return this.runTxImmediate(() => ops.set(args[0], args[1], opts))
      }
      case 'DEL':
      case 'UNLINK':
        return this.runTxImmediate(() => ops.del(...args))
      case 'EXISTS': {
        let count = 0
        for (const k of args) count += ops.exists(k)
        return count
      }
      case 'INCR':
        return this.runTxImmediate(() => ops.incr(args[0]))
      case 'EXPIRE':
        return this.runTxImmediate(() => ops.expire(args[0], Number(args[1])))
      case 'PEXPIRE':
        return this.runTxImmediate(() => ops.pexpire(args[0], Number(args[1])))
      case 'PTTL':
        return ops.pttl(args[0])
      case 'HGET':
        return ops.hget(args[0], args[1])
      case 'HMGET': {
        const parsed = this.readParsed<Record<string, string>>(args[0], 'hash', true)
        const fields = args.slice(1)
        if (!parsed) return fields.map(() => null)
        return fields.map(f => (Object.hasOwn(parsed.value, f) ? parsed.value[f] : null))
      }
      case 'HEXISTS':
        return ops.hexists(args[0], args[1])
      case 'HSET':
      case 'HMSET':
        return this.runTxImmediate(() => ops.hset(args[0], ...args.slice(1)))
      case 'HDEL':
        return this.runTxImmediate(() => ops.hdel(args[0], ...args.slice(1)))
      case 'HINCRBY':
        return this.runTxImmediate(() => ops.hincrby(args[0], args[1], Number(args[2])))
      case 'HGETALL':
        return ops.hgetall(args[0])
      case 'LPUSH':
        return this.runTxImmediate(() => ops.lpush(args[0], ...args.slice(1)))
      case 'RPUSH':
        return this.runTxImmediate(() => ops.rpush(args[0], ...args.slice(1)))
      case 'LPOP':
        return this.runTxImmediate(() => ops.lpop(args[0]))
      case 'RPOP':
        return this.runTxImmediate(() => {
          const parsed = this.readParsed<string[]>(args[0], 'list')
          if (!parsed || parsed.value.length === 0) return null
          const val = parsed.value.pop()!
          if (parsed.value.length === 0) this.deleteRow(args[0])
          else this.putRow(args[0], 'list', parsed.value, parsed.expiresAt)
          return val
        })
      case 'LRANGE':
        return ops.lrange(args[0], Number(args[1]), Number(args[2]))
      case 'LREM':
        return this.runTxImmediate(() => ops.lrem(args[0], Number(args[1]), args[2]))
      case 'LLEN': {
        const parsed = this.readParsed<string[]>(args[0], 'list', true)
        return parsed ? parsed.value.length : 0
      }
      case 'LTRIM':
        return this.runTxImmediate(() => ops.ltrim(args[0], Number(args[1]), Number(args[2])))
      case 'LPOS':
        return ops.lpos(args[0], args[1])
      case 'SADD':
        return this.runTxImmediate(() => ops.sadd(args[0], ...args.slice(1)))
      case 'SREM':
        return this.runTxImmediate(() => ops.srem(args[0], ...args.slice(1)))
      case 'SMEMBERS':
        return ops.smembers(args[0])
      case 'SCARD':
        return ops.scard(args[0])
      case 'SISMEMBER': {
        const parsed = this.readParsed<string[]>(args[0], 'set', true)
        return parsed?.value.includes(String(args[1])) ? 1 : 0
      }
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
        return this.runTxImmediate(() => this.zaddBatch(args[0], pairs, flags))
      }
      case 'ZCOUNT':
        return this.zcountBounds(args[0], parseScoreBoundArg(args[1]), parseScoreBoundArg(args[2]))
      case 'ZREM':
        return this.runTxImmediate(() => ops.zrem(args[0], ...args.slice(1)))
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
        return this.zrangebyscoreBounds(args[0], min, max, limit)
      }
      case 'ZREMRANGEBYSCORE': {
        const min = parseScoreBoundArg(args[1])
        const max = parseScoreBoundArg(args[2])
        return this.runTxImmediate(() => this.zremrangebyscoreBounds(args[0], min, max))
      }
      case 'KEYS':
        return this.keys(args[0] || '*')
      case 'SCAN': {
        const cursorKey = String(args[0] || '0')
        let match = '*'
        let count = 100
        for (let i = 1; i < args.length; i++) {
          const flag = args[i].toUpperCase()
          if (flag === 'MATCH') match = args[++i] || '*'
          else if (flag === 'COUNT') {
            const parsedCount = Number(args[++i])
            count = Number.isFinite(parsedCount) && parsedCount > 0 ? Math.floor(parsedCount) : 100
          }
        }
        const re = match === '*' ? null : globToRegExp(match)
        let lastKey: string | null = null
        if (cursorKey !== '0') {
          const stored = this.scanCursors.get(cursorKey)
          this.scanCursors.delete(cursorKey)
          if (stored === undefined) return ['0', []]
          lastKey = stored
        }

        const now = Date.now()
        // Keyset pagination: O(log N + count), immune to mid-scan deletes and SQLite GLOB metacharacters
        const rows = lastKey === null
          ? this.stmtScanFirst.all(count + 1)
          : this.stmtScanAfter.all(lastKey, count + 1)
        const hasMore = rows.length > count
        const page = hasMore ? rows.slice(0, count) : rows
        const out: string[] = []
        for (const row of page) {
          if (row.expires_at !== null && now >= row.expires_at) {
            continue
          }
          if (!re || re.test(row.k)) {
            out.push(row.k)
          }
        }
        if (!hasMore || page.length === 0) {
          return ['0', out]
        }
        const nextId = String(this.nextScanCursorId++)
        if (this.scanCursors.size >= 128) {
          const oldest = this.scanCursors.keys().next().value
          if (oldest) this.scanCursors.delete(oldest)
        }
        this.scanCursors.set(nextId, page[page.length - 1].k)
        return [nextId, out]
      }
      default:
        throw new Error(`DatabaseRedisClient: unsupported command "${command}"`)
    }
  }
}
