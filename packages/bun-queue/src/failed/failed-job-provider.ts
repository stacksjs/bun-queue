import type { RedisClient } from 'bun'
import type { JobOptions, QueueConfig } from '../types'
import { Database } from 'bun:sqlite'
import { createLogger } from '../logger'
import { generateId, getRedisClient, hasExternalClient, normalizeHash } from '../utils'

export interface FailedJob {
  id: string
  connection: string
  queue: string
  payload: string
  exception: string
  failed_at: Date
  options?: JobOptions
}

export interface FailedJobListOptions {
  limit?: number
  offset?: number
}

export interface FailedJobRetention {
  /** Drop records older than this (ms). */
  maxAge?: number
  /** Keep only this many records, the newest ones. */
  maxCount?: number
}

export interface FailedJobProvider {
  log: (connection: string, queue: string, payload: string, exception: Error, options?: JobOptions) => Promise<string>
  all: (options?: FailedJobListOptions) => Promise<FailedJob[]>
  find: (id: string) => Promise<FailedJob | null>
  claim?: (id: string) => Promise<FailedJob | null>
  restore?: (job: FailedJob) => Promise<void>
  forget: (id: string) => Promise<boolean>
  flush: (hours?: number) => Promise<void>
  prune: (hours: number) => Promise<number>
  /** Drop the oldest records beyond these limits. */
  trim?: (limits: FailedJobRetention) => Promise<number>
  count: () => Promise<number>
  close: () => void
}

function sanitizeTableName(name: string): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) {
    throw new Error(`Invalid SQL table name: "${name}"`)
  }
  return name
}

function parseOptionalJobOptions(raw?: string | null): JobOptions | undefined {
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? (parsed as JobOptions) : undefined
  }
  catch {
    return undefined
  }
}

/**
 * Real Redis/Valkey/Dragonfly/Memory-backed FailedJobProvider using a sorted set
 * indexed by failure timestamp plus per-job hashes, with chunked batch deletions.
 */
export class RedisFailedJobProvider implements FailedJobProvider {
  private readonly prefix: string
  private readonly client: RedisClient
  private readonly ownsClient: boolean
  private readonly logger = createLogger('failed-jobs')

  constructor(prefix = 'failed_jobs', clientOrConfig?: RedisClient | QueueConfig) {
    this.prefix = prefix
    if (clientOrConfig && 'send' in clientOrConfig && typeof clientOrConfig.send === 'function') {
      this.client = clientOrConfig as RedisClient
      this.ownsClient = false
    }
    else {
      const options = clientOrConfig as QueueConfig | undefined
      this.client = getRedisClient(options)
      this.ownsClient = !hasExternalClient(options)
    }
  }

  close(): void {
    if (this.ownsClient) {
      try {
        this.client.close()
      }
      catch {
        // Ignore already-closed client
      }
    }
  }

  private indexKey(): string {
    return `${this.prefix}:index`
  }

  private itemKey(id: string): string {
    return `${this.prefix}:item:${id}`
  }

  async log(
    connection: string,
    queue: string,
    payload: string,
    exception: Error,
    options?: JobOptions,
  ): Promise<string> {
    const id = `failed_${generateId()}`
    const failedAtMs = Date.now()
    const exceptionText = exception.stack || exception.message || String(exception)

    const fields: string[] = [
      'id',
      id,
      'connection',
      connection,
      'queue',
      queue,
      'payload',
      payload,
      'exception',
      exceptionText,
      'failed_at',
      String(failedAtMs),
    ]
    if (options) {
      fields.push('options', JSON.stringify(options))
    }

    await this.client.send('HSET', [this.itemKey(id), ...fields])
    await this.client.send('ZADD', [this.indexKey(), String(failedAtMs), id])

    this.logger.debug(`Logged failed job ${id} from queue ${queue}`)
    return id
  }

  async all(options?: FailedJobListOptions): Promise<FailedJob[]> {
    const offset = options?.offset !== undefined && Number.isFinite(options.offset)
      ? Math.max(0, Math.floor(options.offset))
      : 0
    const end = options?.limit !== undefined && Number.isFinite(options.limit)
      ? (Math.floor(options.limit) <= 0 ? -2 : offset + Math.floor(options.limit) - 1)
      : -1
    if (end === -2) return []

    const ids = await this.client.send('ZRANGE', [this.indexKey(), String(offset), String(end)]) as string[]
    if (!ids || ids.length === 0) return []

    const out: FailedJob[] = []
    const chunkSize = 50
    for (let i = 0; i < ids.length; i += chunkSize) {
      const records = await Promise.all(ids.slice(i, i + chunkSize).map(id => this.find(id)))
      for (const r of records) {
        if (r) out.push(r)
      }
    }
    return out
  }

  /**
   * Atomically claim and remove a failed job so concurrent retry() callers cannot duplicate it.
   */
  async claim(id: string): Promise<FailedJob | null> {
    const removedIdx = Number(await this.client.send('ZREM', [this.indexKey(), id]))
    if (removedIdx === 0) {
      return null
    }
    const job = await this.find(id)
    await this.client.send('DEL', [this.itemKey(id)])
    return job
  }

  /**
   * Restore a previously claimed failed job on retry rollback (zero data loss).
   */
  async restore(job: FailedJob): Promise<void> {
    const failedAtMs = job.failed_at instanceof Date ? job.failed_at.getTime() : Date.now()
    const fields: string[] = [
      'id',
      job.id,
      'connection',
      job.connection,
      'queue',
      job.queue,
      'payload',
      job.payload,
      'exception',
      job.exception,
      'failed_at',
      String(failedAtMs),
    ]
    if (job.options) {
      fields.push('options', JSON.stringify(job.options))
    }
    await this.client.send('HSET', [this.itemKey(job.id), ...fields])
    await this.client.send('ZADD', [this.indexKey(), String(failedAtMs), job.id])
  }

  async find(id: string): Promise<FailedJob | null> {
    const raw = await this.client.send('HGETALL', [this.itemKey(id)])
    const hash = normalizeHash(raw)
    if (!hash) return null

    const ts = Number.parseInt(hash.failed_at || '0', 10) || 0
    return {
      id: hash.id || id,
      connection: hash.connection || '',
      queue: hash.queue || '',
      payload: hash.payload || '{}',
      exception: hash.exception || '',
      failed_at: new Date(ts),
      options: parseOptionalJobOptions(hash.options),
    }
  }

  async forget(id: string): Promise<boolean> {
    const removedIdx = Number(await this.client.send('ZREM', [this.indexKey(), id]))
    const removedHash = Number(await this.client.send('DEL', [this.itemKey(id)]))
    return removedIdx > 0 || removedHash > 0
  }

  async flush(hours?: number): Promise<void> {
    if (hours !== undefined) {
      await this.prune(hours)
      return
    }

    // Drain in bounded batches up to flush-start timestamp so concurrently logged failures are not dropped
    const cutoff = Date.now()
    const chunkSize = 200
    while (true) {
      const batch = await this.client.send('ZRANGEBYSCORE', [
        this.indexKey(),
        '-inf',
        String(cutoff),
        'LIMIT',
        '0',
        String(chunkSize),
      ]) as string[]
      if (!batch || batch.length === 0) break

      await this.client.send('ZREM', [this.indexKey(), ...batch])
      await this.client.send('DEL', batch.map(id => this.itemKey(id)))
      if (batch.length < chunkSize) break
    }
  }

  async prune(hours: number): Promise<number> {
    const cutoff = Date.now() - Math.max(0, hours) * 60 * 60 * 1000
    return this.removeAll(await this.client.send('ZRANGEBYSCORE', [this.indexKey(), '-inf', String(cutoff)]) as string[])
  }

  async trim({ maxAge, maxCount }: FailedJobRetention): Promise<number> {
    let removed = 0
    if (maxAge !== undefined) {
      removed += await this.removeAll(await this.client.send('ZRANGEBYSCORE', [this.indexKey(), '-inf', String(Date.now() - maxAge)]) as string[])
    }
    if (maxCount !== undefined) {
      removed += await this.removeAll(await this.client.send('ZRANGE', [this.indexKey(), '0', String(-Math.floor(maxCount) - 1)]) as string[])
    }
    return removed
  }

  private async removeAll(ids: string[] | null): Promise<number> {
    for (let i = 0; ids && i < ids.length; i += 200) {
      const slice = ids.slice(i, i + 200)
      await this.client.send('ZREM', [this.indexKey(), ...slice])
      await this.client.send('DEL', slice.map(id => this.itemKey(id)))
    }
    return ids?.length ?? 0
  }

  async count(): Promise<number> {
    return Number(await this.client.send('ZCARD', [this.indexKey()])) || 0
  }
}

/**
 * Real SQLite-backed FailedJobProvider using `bun:sqlite` with 100% parameterized queries.
 */
export class DatabaseFailedJobProvider implements FailedJobProvider {
  private readonly table: string
  private readonly db: Database
  private readonly ownsDb: boolean
  private readonly logger = createLogger('failed-jobs')

  constructor(table = 'failed_jobs', options: { path?: string, db?: Database } = {}) {
    this.table = sanitizeTableName(table)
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
        id TEXT PRIMARY KEY,
        connection TEXT NOT NULL,
        queue TEXT NOT NULL,
        payload TEXT NOT NULL,
        exception TEXT NOT NULL,
        options TEXT,
        failed_at INTEGER NOT NULL
      )
    `)

    // Migrate existing tables missing the optional `options` column cleanly
    const cols = this.db.query(`PRAGMA table_info(${this.table})`).all() as Array<{ name: string }>
    if (!cols.some(c => c.name === 'options')) {
      this.db.run(`ALTER TABLE ${this.table} ADD COLUMN options TEXT`)
    }

    this.db.run(`CREATE INDEX IF NOT EXISTS idx_${this.table}_failed_at ON ${this.table}(failed_at)`)
  }

  close(): void {
    if (this.ownsDb) {
      try {
        this.db.close()
      }
      catch {
        // Ignore already-closed DB handle
      }
    }
  }

  async log(
    connection: string,
    queue: string,
    payload: string,
    exception: Error,
    options?: JobOptions,
  ): Promise<string> {
    const id = `failed_${generateId()}`
    const failedAtMs = Date.now()
    const exceptionText = exception.stack || exception.message || String(exception)
    const optionsJson = options ? JSON.stringify(options) : null

    this.db.query(
      `INSERT INTO ${this.table} (id, connection, queue, payload, exception, options, failed_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, connection, queue, payload, exceptionText, optionsJson, failedAtMs)

    this.logger.debug(`Logged failed job ${id} to SQLite table ${this.table}`)
    return id
  }

  async all(options?: FailedJobListOptions): Promise<FailedJob[]> {
    const hasLimit = options?.limit !== undefined && Number.isFinite(options.limit)
    const limit = hasLimit ? Math.max(0, Math.floor(options!.limit!)) : -1
    const offset = options?.offset !== undefined && Number.isFinite(options.offset)
      ? Math.max(0, Math.floor(options.offset))
      : 0

    if (limit === 0) return []

    const rows = (hasLimit || offset > 0)
      ? this.db.query(
          `SELECT id, connection, queue, payload, exception, options, failed_at FROM ${this.table} ORDER BY failed_at ASC LIMIT ? OFFSET ?`,
        ).all(limit, offset) as Array<{ id: string, connection: string, queue: string, payload: string, exception: string, options: string | null, failed_at: number }>
      : this.db.query(
          `SELECT id, connection, queue, payload, exception, options, failed_at FROM ${this.table} ORDER BY failed_at ASC`,
        ).all() as Array<{ id: string, connection: string, queue: string, payload: string, exception: string, options: string | null, failed_at: number }>

    return rows.map(row => ({
      id: row.id,
      connection: row.connection,
      queue: row.queue,
      payload: row.payload,
      exception: row.exception,
      options: parseOptionalJobOptions(row.options),
      failed_at: new Date(row.failed_at),
    }))
  }

  /**
   * Atomically claim and remove a failed job inside a write transaction.
   */
  async claim(id: string): Promise<FailedJob | null> {
    this.db.run('BEGIN IMMEDIATE')
    try {
      const row = this.db.query(
        `SELECT id, connection, queue, payload, exception, options, failed_at FROM ${this.table} WHERE id = ?`,
      ).get(id) as { id: string, connection: string, queue: string, payload: string, exception: string, options: string | null, failed_at: number } | null

      if (!row) {
        this.db.run('COMMIT')
        return null
      }

      this.db.query(`DELETE FROM ${this.table} WHERE id = ?`).run(id)
      this.db.run('COMMIT')

      return {
        id: row.id,
        connection: row.connection,
        queue: row.queue,
        payload: row.payload,
        exception: row.exception,
        options: parseOptionalJobOptions(row.options),
        failed_at: new Date(row.failed_at),
      }
    }
    catch (err) {
      try {
        this.db.run('ROLLBACK')
      }
      catch {
        // Ignore rollback error
      }
      throw err
    }
  }

  /**
   * Restore a previously claimed failed job on retry rollback.
   */
  async restore(job: FailedJob): Promise<void> {
    const failedAtMs = job.failed_at instanceof Date ? job.failed_at.getTime() : Date.now()
    const optionsJson = job.options ? JSON.stringify(job.options) : null
    this.db.query(
      `INSERT OR REPLACE INTO ${this.table} (id, connection, queue, payload, exception, options, failed_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(job.id, job.connection, job.queue, job.payload, job.exception, optionsJson, failedAtMs)
  }

  async find(id: string): Promise<FailedJob | null> {
    const row = this.db.query(
      `SELECT id, connection, queue, payload, exception, options, failed_at FROM ${this.table} WHERE id = ?`,
    ).get(id) as { id: string, connection: string, queue: string, payload: string, exception: string, options: string | null, failed_at: number } | null

    if (!row) return null
    return {
      id: row.id,
      connection: row.connection,
      queue: row.queue,
      payload: row.payload,
      exception: row.exception,
      options: parseOptionalJobOptions(row.options),
      failed_at: new Date(row.failed_at),
    }
  }

  async forget(id: string): Promise<boolean> {
    const result = this.db.query(`DELETE FROM ${this.table} WHERE id = ?`).run(id)
    return result.changes > 0
  }

  async flush(hours?: number): Promise<void> {
    if (hours !== undefined) {
      await this.prune(hours)
      return
    }
    this.db.query(`DELETE FROM ${this.table}`).run()
  }

  async prune(hours: number): Promise<number> {
    const cutoff = Date.now() - Math.max(0, hours) * 60 * 60 * 1000
    const result = this.db.query(`DELETE FROM ${this.table} WHERE failed_at <= ?`).run(cutoff)
    return result.changes
  }

  async trim({ maxAge, maxCount }: FailedJobRetention): Promise<number> {
    let removed = 0
    if (maxAge !== undefined) {
      removed += this.db.query(`DELETE FROM ${this.table} WHERE failed_at <= ?`).run(Date.now() - maxAge).changes
    }
    if (maxCount !== undefined) {
      removed += this.db.query(
        `DELETE FROM ${this.table} WHERE id IN (SELECT id FROM ${this.table} ORDER BY failed_at DESC, rowid DESC LIMIT -1 OFFSET ?)`,
      ).run(Math.floor(maxCount)).changes
    }
    return removed
  }

  async count(): Promise<number> {
    const row = this.db.query(`SELECT COUNT(*) as total FROM ${this.table}`).get() as { total: number } | null
    return row?.total ?? 0
  }
}
