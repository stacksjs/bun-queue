import type { SQLQueryBindings, Statement } from 'bun:sqlite'
import type { LocalScriptExecutor } from '../commands/script-loader'
import type { ScriptName } from '../commands/scripts'
import type { SyncRedisOps } from './script-executor'
import { Database } from 'bun:sqlite'
import { globToRegExp } from './glob'
import { executeBundledScriptSync } from './script-executor'

type EntryType = 'string' | 'hash' | 'list' | 'set' | 'zset'

const INTEGER_RE = /^-?\d+$/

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

interface KeyRow {
  id: number
  t: EntryType
  /** How many entries a list, hash, set or sorted set has. */
  n: number
  /** Value of a string. */
  v: string | null
  expires_at: number | null
}

interface ZaddFlags {
  nx?: boolean
  xx?: boolean
  gt?: boolean
  lt?: boolean
  ch?: boolean
}

/** Where a range of Redis indexes, which may be negative, starts in `length` entries, and how many it has. */
function resolveRange(start: number, stop: number, length: number): { from: number, count: number } {
  const from = Math.max(0, start < 0 ? length + start : start)
  const to = Math.min(length - 1, stop < 0 ? length + stop : stop)
  return { from, count: Math.max(0, to - from + 1) }
}

/** The statements of a driver. `$` in a name stands for the configured table name. */
function prepareStatements(db: Database, table: string) {
  // eslint-disable-next-line pickier/no-unused-vars
  const sql = <Row, Params extends SQLQueryBindings[]>(text: string) => db.prepare<Row, Params>(text.replaceAll('$', table))
  const ends = (order: 'ASC' | 'DESC') => ({
    entries: sql<{ pos: number, v: string }, [id: number, limit: number, offset: number]>(
      `SELECT pos, v FROM $_lists WHERE id = ? ORDER BY pos ${order} LIMIT ? OFFSET ?`,
    ),
    matches: sql<{ pos: number }, [id: number, value: string, limit: number]>(
      `SELECT pos FROM $_lists WHERE id = ? AND v = ? ORDER BY pos ${order} LIMIT ?`,
    ),
    scores: sql<{ m: string, score: number }, [id: number, limit: number, offset: number]>(
      `SELECT m, score FROM $_scores WHERE id = ? ORDER BY score ${order}, m ${order} LIMIT ? OFFSET ?`,
    ),
  })
  return {
    getKey: sql<KeyRow, [key: string]>('SELECT id, t, n, v, expires_at FROM $_keys WHERE k = ?'),
    addKey: sql<{ id: number }, [key: string, type: EntryType, value: string | null, expiresAt: number | null]>(
      'INSERT INTO $_keys (k, t, n, v, expires_at) VALUES (?, ?, 0, ?, ?) RETURNING id',
    ),
    setString: sql<unknown, [value: string, expiresAt: number | null, id: number]>('UPDATE $_keys SET v = ?, expires_at = ? WHERE id = ?'),
    resize: sql<unknown, [size: number, id: number]>('UPDATE $_keys SET n = ? WHERE id = ?'),
    expireAt: sql<unknown, [expiresAt: number, id: number]>('UPDATE $_keys SET expires_at = ? WHERE id = ?'),
    dropKey: sql<unknown, [id: number]>('DELETE FROM $_keys WHERE id = ?'),
    dropExpired: sql<unknown, [now: number]>('DELETE FROM $_keys WHERE expires_at <= ?'),
    allKeys: sql<{ k: string }, [now: number]>('SELECT k FROM $_keys WHERE expires_at IS NULL OR expires_at > ?'),
    keysAfter: sql<{ k: string, expires_at: number | null }, [after: string, limit: number]>(
      'SELECT k, expires_at FROM $_keys WHERE k > ? ORDER BY k LIMIT ?',
    ),

    addEntry: sql<unknown, [id: number, pos: number, value: string]>('INSERT INTO $_lists (id, pos, v) VALUES (?, ?, ?)'),
    dropEntry: sql<unknown, [id: number, pos: number]>('DELETE FROM $_lists WHERE id = ? AND pos = ?'),
    dropEntriesBefore: sql<unknown, [id: number, pos: number]>('DELETE FROM $_lists WHERE id = ? AND pos < ?'),
    dropEntriesAfter: sql<unknown, [id: number, pos: number]>('DELETE FROM $_lists WHERE id = ? AND pos > ?'),
    countEntriesBefore: sql<{ n: number }, [id: number, pos: number]>('SELECT COUNT(*) AS n FROM $_lists WHERE id = ? AND pos < ?'),

    getField: sql<{ v: string | null }, [id: number, field: string]>('SELECT v FROM $_fields WHERE id = ? AND m = ?'),
    allFields: sql<{ m: string, v: string | null }, [id: number]>('SELECT m, v FROM $_fields WHERE id = ?'),
    addField: sql<unknown, [id: number, field: string, value: string | null]>('INSERT INTO $_fields (id, m, v) VALUES (?, ?, ?)'),
    setField: sql<unknown, [value: string, id: number, field: string]>('UPDATE $_fields SET v = ? WHERE id = ? AND m = ?'),
    dropField: sql<unknown, [id: number, field: string]>('DELETE FROM $_fields WHERE id = ? AND m = ?'),

    getScore: sql<{ score: number }, [id: number, member: string]>('SELECT score FROM $_scores WHERE id = ? AND m = ?'),
    putScore: sql<unknown, [id: number, member: string, score: number]>(
      'INSERT INTO $_scores (id, m, score) VALUES (?, ?, ?) ON CONFLICT (id, m) DO UPDATE SET score = excluded.score',
    ),
    dropScore: sql<unknown, [id: number, member: string]>('DELETE FROM $_scores WHERE id = ? AND m = ?'),

    first: ends('ASC'),
    last: ends('DESC'),
  }
}

/**
 * RedisClient-compatible driver that keeps its data in SQLite, with prepared statements, WAL mode
 * and `BEGIN IMMEDIATE` transactions.
 *
 * `<table>_keys` has a row for every key with its type and size. What is in a key has rows of its
 * own: the entries of lists in `<table>_lists`, the fields of hashes and the members of sets in
 * `<table>_fields`, the members of sorted sets in `<table>_scores`. All of them are found through
 * an index, so that an operation takes as long with a million jobs as with one.
 */
export class DatabaseRedisClient implements LocalScriptExecutor {
  connected = true
  private readonly db: Database
  private readonly table: string
  private readonly ownsDb: boolean
  private readonly sql: ReturnType<typeof prepareStatements>
  private readonly transaction: ReturnType<Database['transaction']>
  private readonly scanCursors = new Map<string, string>()
  private nextScanCursorId = 1
  private writeCounter = 0

  constructor(options: { path?: string, table?: string, db?: Database } = {}) {
    this.table = sanitizeTablePrefix(options.table || 'bun_queue_kv')
    this.db = options.db ?? new Database(options.path || ':memory:')
    this.ownsDb = !options.db
    this.db.run('PRAGMA busy_timeout = 5000;')
    if (this.ownsDb && options.path && options.path !== ':memory:') {
      this.db.run('PRAGMA journal_mode = WAL;')
      this.db.run('PRAGMA synchronous = NORMAL;')
    }

    this.transaction = this.db.transaction((fn: () => unknown) => fn())
    this.write(() => this.createTables())
    this.sql = prepareStatements(this.db, this.table)
    this.write(() => this.adoptOldTable())
  }

  private write<T>(fn: () => T): T {
    return this.transaction.immediate(fn) as T
  }

  /** Several statements that see the same state, whatever other processes do. */
  private read<T>(fn: () => T): T {
    return this.transaction.deferred(fn) as T
  }

  private createTables(): void {
    const { table } = this
    const statements = [
      `CREATE TABLE IF NOT EXISTS ${table}_keys (
        id INTEGER PRIMARY KEY, k TEXT NOT NULL UNIQUE, t TEXT NOT NULL, n INTEGER NOT NULL, v TEXT, expires_at INTEGER
      )`,
      `CREATE INDEX IF NOT EXISTS ${table}_keys_expiry ON ${table}_keys (expires_at) WHERE expires_at IS NOT NULL`,
      `CREATE TABLE IF NOT EXISTS ${table}_lists (id INTEGER, pos INTEGER, v TEXT NOT NULL, PRIMARY KEY (id, pos)) WITHOUT ROWID`,
      `CREATE INDEX IF NOT EXISTS ${table}_lists_value ON ${table}_lists (id, v)`,
      `CREATE TABLE IF NOT EXISTS ${table}_fields (id INTEGER, m TEXT, v TEXT, PRIMARY KEY (id, m)) WITHOUT ROWID`,
      `CREATE TABLE IF NOT EXISTS ${table}_scores (id INTEGER, m TEXT, score REAL NOT NULL, PRIMARY KEY (id, m)) WITHOUT ROWID`,
      `CREATE INDEX IF NOT EXISTS ${table}_scores_order ON ${table}_scores (id, score, m)`,
      `CREATE TRIGGER IF NOT EXISTS ${table}_keys_deleted AFTER DELETE ON ${table}_keys BEGIN
        DELETE FROM ${table}_lists WHERE id = OLD.id;
        DELETE FROM ${table}_fields WHERE id = OLD.id;
        DELETE FROM ${table}_scores WHERE id = OLD.id;
      END`,
    ]
    for (const statement of statements) this.db.run(statement)
  }

  /**
   * Take over the data of bun-queue 0.1.12 and before, which had one table with a JSON value for
   * every key. The table is removed, so that a process with such a version fails, rather than
   * adding jobs that nobody sees.
   */
  private adoptOldTable(): void {
    const { table, ops } = this
    if (!this.db.query('SELECT 1 FROM sqlite_master WHERE type = \'table\' AND name = ?').get(table)) return
    const old = this.db.prepare<{ k: string, t: EntryType, v: string, expires_at: number | null }, [string]>(
      `SELECT k, t, v, expires_at FROM ${table} WHERE k > ? ORDER BY k LIMIT 1`,
    )
    for (let row = old.get(''); row; row = old.get(row.k)) {
      const { k, t, v, expires_at: expiresAt } = row
      const ttl = expiresAt === null ? null : expiresAt - Date.now()
      if (ttl !== null && ttl <= 0) continue
      if (t === 'string') {
        ops.set(k, v)
      }
      else {
        const value = JSON.parse(v)
        if (t === 'list') for (const entry of value) ops.rpush(k, entry)
        else if (t === 'set') for (const member of value) ops.sadd(k, member)
        else if (t === 'hash') for (const [field, content] of Object.entries<string>(value)) ops.hset(k, field, content)
        else for (const [member, score] of Object.entries<number>(value)) ops.zadd(k, score, member)
      }
      if (ttl !== null) ops.pexpire(k, ttl)
    }
    old.finalize()
    this.db.run(`DROP TABLE ${table}`)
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

  /** The row of a key that has not expired. */
  private getRow(key: string): KeyRow | null {
    const row = this.sql.getKey.get(key)
    return row && (row.expires_at === null || row.expires_at > Date.now()) ? row : null
  }

  private find(key: string, type: EntryType): KeyRow | null {
    const row = this.getRow(key)
    if (row && row.t !== type) throw wrongTypeError()
    return row
  }

  /** The row of `key`, which is created if there is none. It must get an entry then. */
  private open(key: string, type: EntryType, value: string | null = null, expiresAt: number | null = null): KeyRow {
    const found = this.find(key, type)
    if (found) return found
    this.writeCounter += 1
    if ((this.writeCounter & 255) === 0) this.sql.dropExpired.run(Date.now())
    const expired = this.sql.getKey.get(key)
    if (expired) this.sql.dropKey.run(expired.id)
    return { id: this.sql.addKey.get(key, type, value, expiresAt)!.id, t: type, n: 0, v: value, expires_at: expiresAt }
  }

  /** Save the new size of a key, which is gone once it is empty. */
  private resize(row: KeyRow, size: number): void {
    if (size === 0) this.sql.dropKey.run(row.id)
    else if (size !== row.n) this.sql.resize.run(size, row.id)
    row.n = size
  }

  private push(key: string, values: string[], step: 1 | -1): number {
    const row = this.open(key, 'list')
    const { entries } = step === 1 ? this.sql.last : this.sql.first
    let pos = entries.get(row.id, 1, 0)?.pos ?? 0
    for (const value of values) this.sql.addEntry.run(row.id, pos += step, String(value))
    this.resize(row, row.n + values.length)
    return row.n
  }

  private pop(key: string, end: 'first' | 'last'): string | null {
    const row = this.find(key, 'list')
    const entry = row && this.sql[end].entries.get(row.id, 1, 0)
    if (!entry) return null
    this.sql.dropEntry.run(row.id, entry.pos)
    this.resize(row, row.n - 1)
    return entry.v
  }

  /** `count` rows from the index `from`, read from whichever end is nearer. */
  private slice<Row>(row: KeyRow, kind: 'entries' | 'scores', from: number, count: number): Row[] {
    if (count === 0) return []
    const behind = row.n - from - count
    if (from <= behind) return this.sql.first[kind].all(row.id, count, from) as Row[]
    return (this.sql.last[kind].all(row.id, count, behind) as Row[]).reverse()
  }

  private getFields(key: string, fields: string[]): Array<string | null> {
    const row = this.find(key, 'hash')
    return fields.map(field => row ? this.sql.getField.get(row.id, field)?.v ?? null : null)
  }

  private readonly ops: SyncRedisOps = {
    get: key => this.find(key, 'string')?.v ?? null,

    set: (key, value, opts) => {
      if (opts?.px !== undefined && (!Number.isFinite(opts.px) || opts.px <= 0)) {
        throw invalidExpireError()
      }
      if (opts?.ex !== undefined && (!Number.isFinite(opts.ex) || opts.ex <= 0)) {
        throw invalidExpireError()
      }
      const existing = this.getRow(key)
      if (opts?.nx && existing) return null
      const ttl = opts?.px ?? (opts?.ex === undefined ? undefined : opts.ex * 1000)
      const expiresAt = ttl === undefined ? null : Date.now() + ttl
      if (existing && existing.t !== 'string') this.sql.dropKey.run(existing.id)
      const row = this.open(key, 'string', String(value), expiresAt)
      if (existing?.id === row.id) this.sql.setString.run(String(value), expiresAt, row.id)
      return 'OK'
    },

    del: (...keys) => {
      let deleted = 0
      for (const key of keys) {
        const row = this.getRow(key)
        if (!row) continue
        this.sql.dropKey.run(row.id)
        deleted += 1
      }
      return deleted
    },

    exists: key => this.getRow(key) ? 1 : 0,

    type: key => this.getRow(key)?.t ?? 'none',

    incr: (key) => {
      const row = this.open(key, 'string', '0')
      const num = Number(row.v)
      if (!INTEGER_RE.test(row.v!) || !Number.isSafeInteger(num)) {
        throw new Error('ERR value is not an integer or out of range')
      }
      if (!Number.isSafeInteger(num + 1)) {
        throw new Error('ERR increment or decrement would overflow')
      }
      this.sql.setString.run(String(num + 1), row.expires_at, row.id)
      return num + 1
    },

    expire: (key, seconds) => this.ops.pexpire(key, seconds * 1000),

    pexpire: (key, ms) => {
      const row = this.getRow(key)
      if (!row) return 0
      if (ms <= 0) this.sql.dropKey.run(row.id)
      else this.sql.expireAt.run(Date.now() + ms, row.id)
      return 1
    },

    pttl: (key) => {
      const row = this.getRow(key)
      if (!row) return -2
      return row.expires_at === null ? -1 : Math.max(0, row.expires_at - Date.now())
    },

    hget: (key, field) => this.getFields(key, [field])[0],

    hgetall: (key) => {
      const row = this.find(key, 'hash')
      return Object.fromEntries(row ? this.sql.allFields.all(row.id).map(({ m, v }) => [m, v!]) : [])
    },

    hexists: (key, field) => this.getFields(key, [field])[0] === null ? 0 : 1,

    hset: (key, ...fieldValues) => {
      const row = this.open(key, 'hash')
      let added = 0
      for (let i = 0; i < fieldValues.length; i += 2) {
        const field = String(fieldValues[i])
        const value = String(fieldValues[i + 1] ?? '')
        if (this.sql.getField.get(row.id, field)) {
          this.sql.setField.run(value, row.id, field)
        }
        else {
          this.sql.addField.run(row.id, field, value)
          added += 1
        }
      }
      this.resize(row, row.n + added)
      return added
    },

    hdel: (key, ...fields) => this.dropFields(key, 'hash', fields),

    hincrby: (key, field, increment) => {
      const raw = this.getFields(key, [field])[0] ?? '0'
      const num = Number(raw)
      if (!INTEGER_RE.test(raw) || !Number.isSafeInteger(num)) {
        throw new Error('ERR hash value is not an integer')
      }
      const next = num + increment
      if (!Number.isSafeInteger(next)) {
        throw new Error('ERR increment or decrement would overflow')
      }
      this.ops.hset(key, field, String(next))
      return next
    },

    lpush: (key, ...values) => this.push(key, values, -1),

    rpush: (key, ...values) => this.push(key, values, 1),

    lpop: key => this.pop(key, 'first'),

    lrange: (key, start, stop) => {
      const row = this.find(key, 'list')
      if (!row) return []
      const { from, count } = resolveRange(start, stop, row.n)
      return this.slice<{ v: string }>(row, 'entries', from, count).map(entry => entry.v)
    },

    lrem: (key, count, value) => {
      const row = this.find(key, 'list')
      if (!row) return 0
      const { matches } = count < 0 ? this.sql.last : this.sql.first
      const found = matches.all(row.id, String(value), count === 0 ? -1 : Math.abs(count))
      for (const { pos } of found) this.sql.dropEntry.run(row.id, pos)
      this.resize(row, row.n - found.length)
      return found.length
    },

    ltrim: (key, start, stop) => {
      const row = this.find(key, 'list')
      if (!row) return 'OK'
      const { from, count } = resolveRange(start, stop, row.n)
      if (count > 0) {
        const [first] = this.slice<{ pos: number }>(row, 'entries', from, 1)
        const [last] = this.slice<{ pos: number }>(row, 'entries', from + count - 1, 1)
        this.sql.dropEntriesBefore.run(row.id, first.pos)
        this.sql.dropEntriesAfter.run(row.id, last.pos)
      }
      this.resize(row, count)
      return 'OK'
    },

    lpos: (key, value) => {
      const row = this.find(key, 'list')
      const found = row && this.sql.first.matches.get(row.id, String(value), 1)
      return found ? this.sql.countEntriesBefore.get(row.id, found.pos)!.n : null
    },

    llen: key => this.find(key, 'list')?.n ?? 0,

    sadd: (key, ...members) => {
      const row = this.open(key, 'set')
      let added = 0
      for (const member of members) {
        if (this.sql.getField.get(row.id, String(member))) continue
        this.sql.addField.run(row.id, String(member), null)
        added += 1
      }
      this.resize(row, row.n + added)
      return added
    },

    srem: (key, ...members) => this.dropFields(key, 'set', members),

    smembers: (key) => {
      const row = this.find(key, 'set')
      return row ? this.sql.allFields.all(row.id).map(field => field.m) : []
    },

    sismember: (key, member) => {
      const row = this.find(key, 'set')
      return row && this.sql.getField.get(row.id, String(member)) ? 1 : 0
    },

    scard: key => this.find(key, 'set')?.n ?? 0,

    zadd: (key, score, member) => this.zaddBatch(key, [[score, member]], {}),

    zrem: (key, ...members) => {
      const row = this.find(key, 'zset')
      if (!row) return 0
      let removed = 0
      for (const member of members) {
        if (!this.sql.getScore.get(row.id, String(member))) continue
        this.sql.dropScore.run(row.id, String(member))
        removed += 1
      }
      this.resize(row, row.n - removed)
      return removed
    },

    zscore: (key, member) => {
      const row = this.find(key, 'zset')
      const found = row && this.sql.getScore.get(row.id, String(member))
      return found ? String(found.score) : null
    },

    zcard: key => this.find(key, 'zset')?.n ?? 0,

    zrange: (key, start, stop, withScores = false) => {
      const row = this.find(key, 'zset')
      if (!row) return []
      const { from, count } = resolveRange(start, stop, row.n)
      return this.slice<{ m: string, score: number }>(row, 'scores', from, count)
        .flatMap(({ m, score }) => withScores ? [m, String(score)] : [m])
    },

    zrangebyscore: (key, min, max, limit) =>
      this.zrangebyscoreBounds(key, { value: min, exclusive: false }, { value: max, exclusive: false }, limit),

    zremrangebyscore: (key, min, max) =>
      this.zremrangebyscoreBounds(key, { value: min, exclusive: false }, { value: max, exclusive: false }),
  }

  private dropFields(key: string, type: 'hash' | 'set', fields: string[]): number {
    const row = this.find(key, type)
    if (!row) return 0
    let deleted = 0
    for (const field of fields) {
      if (!this.sql.getField.get(row.id, String(field))) continue
      this.sql.dropField.run(row.id, String(field))
      deleted += 1
    }
    this.resize(row, row.n - deleted)
    return deleted
  }

  private zaddBatch(key: string, pairs: Array<[number, string]>, flags: ZaddFlags): number {
    if (flags.xx && !this.find(key, 'zset')) return 0
    const row = this.open(key, 'zset')
    let size = row.n
    let changed = 0
    for (const [score, rawMember] of pairs) {
      const member = String(rawMember)
      const existing = this.sql.getScore.get(row.id, member)
      if (existing ? flags.nx : flags.xx) continue
      if (existing) {
        if (existing.score === score || (flags.gt && score < existing.score) || (flags.lt && score > existing.score)) continue
        changed += 1
      }
      else {
        size += 1
      }
      this.sql.putScore.run(row.id, member, score)
    }
    const added = size - row.n
    this.resize(row, size)
    return flags.ch ? added + changed : added
  }

  /** A statement about the members of a sorted set whose score is within bounds. */
  private byScore<Row>(before: string, min: ScoreBound, max: ScoreBound, after = ''): Statement<Row, SQLQueryBindings[]> {
    return this.db.query<Row, SQLQueryBindings[]>(
      `${before} FROM ${this.table}_scores WHERE id = ? AND score ${min.exclusive ? '>' : '>='} ? AND score ${max.exclusive ? '<' : '<='} ? ${after}`,
    )
  }

  private zcountBounds(key: string, min: ScoreBound, max: ScoreBound): number {
    const row = this.find(key, 'zset')
    return row ? this.byScore<{ n: number }>('SELECT COUNT(*) AS n', min, max).get(row.id, min.value, max.value)!.n : 0
  }

  private zrangebyscoreBounds(
    key: string,
    min: ScoreBound,
    max: ScoreBound,
    limit: { offset: number, count: number } = { offset: 0, count: -1 },
  ): string[] {
    const row = this.find(key, 'zset')
    if (!row) return []
    return this.byScore<{ m: string }>('SELECT m', min, max, 'ORDER BY score, m LIMIT ? OFFSET ?')
      .all(row.id, min.value, max.value, limit.count, Math.max(0, limit.offset))
      .map(({ m }) => m)
  }

  private zremrangebyscoreBounds(key: string, min: ScoreBound, max: ScoreBound): number {
    const row = this.find(key, 'zset')
    if (!row) return 0
    const removed = this.zcountBounds(key, min, max)
    if (removed > 0) this.byScore('DELETE', min, max).run(row.id, min.value, max.value)
    this.resize(row, row.n - removed)
    return removed
  }

  async get(key: string): Promise<string | null> {
    return this.read(() => this.ops.get(key))
  }

  async set(key: string, value: string): Promise<'OK'> {
    return this.write(() => this.ops.set(key, value) as 'OK')
  }

  async del(...keys: string[]): Promise<number> {
    return this.write(() => this.ops.del(...keys))
  }

  async exists(key: string): Promise<boolean> {
    return this.read(() => this.ops.exists(key)) === 1
  }

  async incr(key: string): Promise<number> {
    return this.write(() => this.ops.incr(key))
  }

  async expire(key: string, seconds: number): Promise<number> {
    return this.write(() => this.ops.expire(key, seconds))
  }

  async hgetall(key: string): Promise<Record<string, string>> {
    return this.read(() => this.ops.hgetall(key))
  }

  async keys(pattern: string): Promise<string[]> {
    const re = pattern === '*' ? null : globToRegExp(pattern)
    return this.sql.allKeys.all(Date.now()).map(row => row.k).filter(key => !re || re.test(key))
  }

  async execBundledScript(name: ScriptName, keys: string[], args: string[]): Promise<any> {
    return this.write(() => executeBundledScriptSync(this.ops, name, keys, args))
  }

  async send(command: string, args: string[] = []): Promise<any> {
    const cmd = command.toUpperCase()
    const ops = this.ops

    switch (cmd) {
      case 'PING':
        return 'PONG'
      case 'GET':
        return this.read(() => ops.get(args[0]))
      case 'MGET':
        return this.read(() => args.map(key => ops.get(key)))
      case 'SET': {
        const opts: { nx?: boolean, px?: number, ex?: number } = {}
        for (let i = 2; i < args.length; i++) {
          const flag = args[i].toUpperCase()
          if (flag === 'NX') opts.nx = true
          else if (flag === 'PX') opts.px = Number(args[++i])
          else if (flag === 'EX') opts.ex = Number(args[++i])
        }
        return this.write(() => ops.set(args[0], args[1], opts))
      }
      case 'DEL':
      case 'UNLINK':
        return this.write(() => ops.del(...args))
      case 'EXISTS':
        return this.read(() => args.filter(key => ops.exists(key)).length)
      case 'INCR':
        return this.write(() => ops.incr(args[0]))
      case 'EXPIRE':
        return this.write(() => ops.expire(args[0], Number(args[1])))
      case 'PEXPIRE':
        return this.write(() => ops.pexpire(args[0], Number(args[1])))
      case 'PTTL':
        return this.read(() => ops.pttl(args[0]))
      case 'HGET':
        return this.read(() => ops.hget(args[0], args[1]))
      case 'HMGET':
        return this.read(() => this.getFields(args[0], args.slice(1)))
      case 'HEXISTS':
        return this.read(() => ops.hexists(args[0], args[1]))
      case 'HSET':
      case 'HMSET':
        return this.write(() => ops.hset(args[0], ...args.slice(1)))
      case 'HDEL':
        return this.write(() => ops.hdel(args[0], ...args.slice(1)))
      case 'HINCRBY':
        return this.write(() => ops.hincrby(args[0], args[1], Number(args[2])))
      case 'HGETALL':
        return this.read(() => ops.hgetall(args[0]))
      case 'LPUSH':
        return this.write(() => ops.lpush(args[0], ...args.slice(1)))
      case 'RPUSH':
        return this.write(() => ops.rpush(args[0], ...args.slice(1)))
      case 'LPOP':
        return this.write(() => ops.lpop(args[0]))
      case 'RPOP':
        return this.write(() => this.pop(args[0], 'last'))
      case 'LRANGE':
        return this.read(() => ops.lrange(args[0], Number(args[1]), Number(args[2])))
      case 'LREM':
        return this.write(() => ops.lrem(args[0], Number(args[1]), args[2]))
      case 'LLEN':
        return this.read(() => ops.llen(args[0]))
      case 'LTRIM':
        return this.write(() => ops.ltrim(args[0], Number(args[1]), Number(args[2])))
      case 'LPOS':
        return this.read(() => ops.lpos(args[0], args[1]))
      case 'SADD':
        return this.write(() => ops.sadd(args[0], ...args.slice(1)))
      case 'SREM':
        return this.write(() => ops.srem(args[0], ...args.slice(1)))
      case 'SMEMBERS':
        return this.read(() => ops.smembers(args[0]))
      case 'SCARD':
        return this.read(() => ops.scard(args[0]))
      case 'SISMEMBER':
        return this.read(() => ops.sismember(args[0], args[1]))
      case 'ZADD': {
        const flags: ZaddFlags = {}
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
        return this.write(() => this.zaddBatch(args[0], pairs, flags))
      }
      case 'ZCOUNT':
        return this.read(() => this.zcountBounds(args[0], parseScoreBoundArg(args[1]), parseScoreBoundArg(args[2])))
      case 'ZREM':
        return this.write(() => ops.zrem(args[0], ...args.slice(1)))
      case 'ZSCORE':
        return this.read(() => ops.zscore(args[0], args[1]))
      case 'ZCARD':
        return this.read(() => ops.zcard(args[0]))
      case 'ZRANGE': {
        const withScores = args.some(a => a.toUpperCase() === 'WITHSCORES')
        return this.read(() => ops.zrange(args[0], Number(args[1]), Number(args[2]), withScores))
      }
      case 'ZRANGEBYSCORE': {
        const min = parseScoreBoundArg(args[1])
        const max = parseScoreBoundArg(args[2])
        const limitIdx = args.findIndex(a => a.toUpperCase() === 'LIMIT')
        const limit = limitIdx !== -1
          ? { offset: Number(args[limitIdx + 1]), count: Number(args[limitIdx + 2]) }
          : undefined
        return this.read(() => this.zrangebyscoreBounds(args[0], min, max, limit))
      }
      case 'ZREMRANGEBYSCORE': {
        const min = parseScoreBoundArg(args[1])
        const max = parseScoreBoundArg(args[2])
        return this.write(() => this.zremrangebyscoreBounds(args[0], min, max))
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
        let lastKey = ''
        if (cursorKey !== '0') {
          const stored = this.scanCursors.get(cursorKey)
          this.scanCursors.delete(cursorKey)
          if (stored === undefined) return ['0', []]
          lastKey = stored
        }

        const now = Date.now()
        // Keyset pagination: O(log N + count), immune to mid-scan deletes and SQLite GLOB metacharacters
        const rows = this.sql.keysAfter.all(lastKey, count + 1)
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
