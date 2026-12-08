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
  private readonly stmtScanPage: Statement<{ k: string, expires_at: number | null }, [string, number, number]>
  private readonly stmtPurgeExpired: Statement<unknown, [number]>
  private readonly runTxImmediate: <T>(fn: () => T) => T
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
    this.stmtScanPage = this.db.prepare<{ k: string, expires_at: number | null }, [string, number, number]>(
      `SELECT k, expires_at FROM ${this.table} WHERE k GLOB ? ORDER BY k LIMIT ? OFFSET ?`,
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

  private getRow(key: string): KvRow | null {
    const row = this.stmtGet.get(key)
    if (!row) return null
    if (row.expires_at !== null && Date.now() >= row.expires_at) {
      this.stmtDel.run(key)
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

  private readParsed<T>(key: string, expected: EntryType): { value: T, expiresAt: number | null } | null {
    const row = this.getRow(key)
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
      const parsed = this.readParsed<string>(key, 'string')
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

    exists: (key: string): number => (this.getRow(key) !== null ? 1 : 0),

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

    hget: (key: string, field: string): string | null => {
      const parsed = this.readParsed<Record<string, string>>(key, 'hash')
      if (!parsed || !Object.hasOwn(parsed.value, field)) return null
      return parsed.value[field]
    },

    hexists: (key: string, field: string): number => {
      const parsed = this.readParsed<Record<string, string>>(key, 'hash')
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
      const parsed = this.readParsed<string[]>(key, 'list')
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
      const parsed = this.readParsed<string[]>(key, 'list')
      if (!parsed) return null
      const idx = parsed.value.indexOf(String(value))
      return idx === -1 ? null : idx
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
      this.putRow(key, 'set', Array.from(set), parsed?.expiresAt ?? null)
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
      if (set.size === 0) this.deleteRow(key)
      else this.putRow(key, 'set', Array.from(set), parsed.expiresAt)
      return removed
    },

    smembers: (key: string): string[] => {
      const parsed = this.readParsed<string[]>(key, 'set')
      return parsed ? [...parsed.value] : []
    },

    scard: (key: string): number => {
      const parsed = this.readParsed<string[]>(key, 'set')
      return parsed ? parsed.value.length : 0
    },

    zadd: (key: string, score: number, member: string): number => {
      const parsed = this.readParsed<Record<string, number>>(key, 'zset')
      const map = parsed ? parsed.value : (Object.create(null) as Record<string, number>)
      const m = String(member)
      const isNew = !Object.hasOwn(map, m)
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
      if (Object.keys(parsed.value).length === 0) this.deleteRow(key)
      else this.putRow(key, 'zset', parsed.value, parsed.expiresAt)
      return removed
    },

    zscore: (key: string, member: string): string | null => {
      const parsed = this.readParsed<Record<string, number>>(key, 'zset')
      if (!parsed) return null
      const m = String(member)
      if (!Object.hasOwn(parsed.value, m)) return null
      return String(parsed.value[m])
    },

    zcard: (key: string): number => {
      const parsed = this.readParsed<Record<string, number>>(key, 'zset')
      return parsed ? Object.keys(parsed.value).length : 0
    },

    zrange: (key: string, start: number, stop: number, withScores = false): string[] => {
      const parsed = this.readParsed<Record<string, number>>(key, 'zset')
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
      const parsed = this.readParsed<Record<string, number>>(key, 'zset')
      if (!parsed) return []
      const matched = Object.entries(parsed.value)
        .filter(([, score]) => score >= min && score <= max)
        .sort((a, b) => (a[1] - b[1]) || compareBinary(a[0], b[0]))
        .map(([member]) => member)
      if (limit) return matched.slice(limit.offset, limit.offset + limit.count)
      return matched
    },

    zremrangebyscore: (key: string, min: number, max: number): number => {
      const parsed = this.readParsed<Record<string, number>>(key, 'zset')
      if (!parsed) return 0
      let removed = 0
      for (const [member, score] of Object.entries(parsed.value)) {
        if (score >= min && score <= max) {
          delete parsed.value[member]
          removed += 1
        }
      }
      if (Object.keys(parsed.value).length === 0) this.deleteRow(key)
      else this.putRow(key, 'zset', parsed.value, parsed.expiresAt)
      return removed
    },
  }

  async get(key: string): Promise<string | null> {
    return this.ops.get(key)
  }

  async set(key: string, value: string): Promise<'OK'> {
    return this.ops.set(key, value) as 'OK'
  }

  async del(...keys: string[]): Promise<number> {
    return this.ops.del(...keys)
  }

  async exists(key: string): Promise<boolean> {
    return this.ops.exists(key) === 1
  }

  async incr(key: string): Promise<number> {
    return this.ops.incr(key)
  }

  async expire(key: string, seconds: number): Promise<number> {
    return this.ops.expire(key, seconds)
  }

  async hgetall(key: string): Promise<Record<string, string>> {
    const parsed = this.readParsed<Record<string, string>>(key, 'hash')
    return parsed ? { ...parsed.value } : {}
  }

  async keys(pattern: string): Promise<string[]> {
    const re = pattern === '*' ? null : globToRegExp(pattern)
    const now = Date.now()
    const rows = this.stmtAllKeys.all()
    const out: string[] = []
    for (const row of rows) {
      if (row.expires_at !== null && now >= row.expires_at) {
        this.deleteRow(row.k)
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
      case 'SET': {
        const opts: { nx?: boolean, px?: number, ex?: number } = {}
        for (let i = 2; i < args.length; i++) {
          const flag = args[i].toUpperCase()
          if (flag === 'NX') opts.nx = true
          else if (flag === 'PX') opts.px = Number(args[++i])
          else if (flag === 'EX') opts.ex = Number(args[++i])
        }
        return ops.set(args[0], args[1], opts)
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
      case 'HGET':
        return ops.hget(args[0], args[1])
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
        return this.hgetall(args[0])
      case 'LPUSH':
        return ops.lpush(args[0], ...args.slice(1))
      case 'RPUSH':
        return ops.rpush(args[0], ...args.slice(1))
      case 'LPOP':
        return ops.lpop(args[0])
      case 'RPOP': {
        const parsed = this.readParsed<string[]>(args[0], 'list')
        if (!parsed || parsed.value.length === 0) return null
        const val = parsed.value.pop()!
        if (parsed.value.length === 0) this.deleteRow(args[0])
        else this.putRow(args[0], 'list', parsed.value, parsed.expiresAt)
        return val
      }
      case 'LRANGE':
        return ops.lrange(args[0], Number(args[1]), Number(args[2]))
      case 'LREM':
        return ops.lrem(args[0], Number(args[1]), args[2])
      case 'LLEN': {
        const parsed = this.readParsed<string[]>(args[0], 'list')
        return parsed ? parsed.value.length : 0
      }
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
      case 'SISMEMBER': {
        const parsed = this.readParsed<string[]>(args[0], 'set')
        return parsed?.value.includes(String(args[1])) ? 1 : 0
      }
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
        return this.keys(args[0] || '*')
      case 'SCAN': {
        const cursor = Number(args[0] || 0)
        let match = '*'
        let count = 100
        for (let i = 1; i < args.length; i++) {
          const flag = args[i].toUpperCase()
          if (flag === 'MATCH') match = args[++i] || '*'
          else if (flag === 'COUNT') count = Math.max(1, Number(args[++i]) || 100)
        }
        const now = Date.now()
        // Fetch count + 1 to detect whether more rows remain without a full table scan
        const rows = this.stmtScanPage.all(match, count + 1, cursor)
        const hasMore = rows.length > count
        const page = hasMore ? rows.slice(0, count) : rows
        const out: string[] = []
        for (const row of page) {
          if (row.expires_at !== null && now >= row.expires_at) {
            this.deleteRow(row.k)
            continue
          }
          out.push(row.k)
        }
        const nextCursor = hasMore ? String(cursor + count) : '0'
        return [nextCursor, out]
      }
      default:
        throw new Error(`DatabaseRedisClient: unsupported command "${command}"`)
    }
  }
}
