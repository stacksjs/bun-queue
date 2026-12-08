import type { RedisClient } from 'bun'
import type { QueueConfig } from '../types'
import { Database } from 'bun:sqlite'
import { createLogger } from '../logger'
import { generateId, getRedisClient, normalizeHash } from '../utils'

export interface FailedJob {
  id: string
  connection: string
  queue: string
  payload: string
  exception: string
  failed_at: Date
}

export interface FailedJobProvider {
  log: (connection: string, queue: string, payload: string, exception: Error) => Promise<string>
  all: () => Promise<FailedJob[]>
  find: (id: string) => Promise<FailedJob | null>
  forget: (id: string) => Promise<boolean>
  flush: (hours?: number) => Promise<void>
  prune: (hours: number) => Promise<number>
  count: () => Promise<number>
}

function sanitizeTableName(name: string): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) {
    throw new Error(`Invalid SQL table name: "${name}"`)
  }
  return name
}

/**
 * Real Redis/Valkey/Dragonfly/Memory-backed FailedJobProvider using a sorted set
 * indexed by failure timestamp plus per-job hashes.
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
      this.client = getRedisClient(clientOrConfig as QueueConfig | undefined)
      this.ownsClient = true
    }
  }

  close(): void {
    if (this.ownsClient) {
      this.client.close()
    }
  }

  private indexKey(): string {
    return `${this.prefix}:index`
  }

  private itemKey(id: string): string {
    return `${this.prefix}:item:${id}`
  }

  async log(connection: string, queue: string, payload: string, exception: Error): Promise<string> {
    const id = `failed_${generateId()}`
    const failedAtMs = Date.now()
    const exceptionText = exception.stack || exception.message || String(exception)

    await this.client.send('HSET', [
      this.itemKey(id),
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
    ])
    await this.client.send('ZADD', [this.indexKey(), String(failedAtMs), id])

    this.logger.debug(`Logged failed job ${id} from queue ${queue}`)
    return id
  }

  async all(): Promise<FailedJob[]> {
    const ids = await this.client.send('ZRANGE', [this.indexKey(), '0', '-1']) as string[]
    if (!ids || ids.length === 0) return []

    const records = await Promise.all(ids.map(id => this.find(id)))
    return records.filter((r): r is FailedJob => r !== null)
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

    const ids = await this.client.send('ZRANGE', [this.indexKey(), '0', '-1']) as string[]
    if (ids && ids.length > 0) {
      await this.client.send('DEL', ids.map(id => this.itemKey(id)))
    }
    await this.client.send('DEL', [this.indexKey()])
  }

  async prune(hours: number): Promise<number> {
    const cutoff = Date.now() - Math.max(0, hours) * 60 * 60 * 1000
    const expiredIds = await this.client.send('ZRANGEBYSCORE', [
      this.indexKey(),
      '-inf',
      String(cutoff),
    ]) as string[]

    if (!expiredIds || expiredIds.length === 0) return 0

    await this.client.send('ZREM', [this.indexKey(), ...expiredIds])
    await this.client.send('DEL', expiredIds.map(id => this.itemKey(id)))
    return expiredIds.length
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
    }

    this.db.run(`
      CREATE TABLE IF NOT EXISTS ${this.table} (
        id TEXT PRIMARY KEY,
        connection TEXT NOT NULL,
        queue TEXT NOT NULL,
        payload TEXT NOT NULL,
        exception TEXT NOT NULL,
        failed_at INTEGER NOT NULL
      )
    `)
    this.db.run(`CREATE INDEX IF NOT EXISTS idx_${this.table}_failed_at ON ${this.table}(failed_at)`)
  }

  close(): void {
    if (this.ownsDb) {
      this.db.close()
    }
  }

  async log(connection: string, queue: string, payload: string, exception: Error): Promise<string> {
    const id = `failed_${generateId()}`
    const failedAtMs = Date.now()
    const exceptionText = exception.stack || exception.message || String(exception)

    this.db.query(
      `INSERT INTO ${this.table} (id, connection, queue, payload, exception, failed_at) VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(id, connection, queue, payload, exceptionText, failedAtMs)

    this.logger.debug(`Logged failed job ${id} to SQLite table ${this.table}`)
    return id
  }

  async all(): Promise<FailedJob[]> {
    const rows = this.db.query(
      `SELECT id, connection, queue, payload, exception, failed_at FROM ${this.table} ORDER BY failed_at ASC`,
    ).all() as Array<{ id: string, connection: string, queue: string, payload: string, exception: string, failed_at: number }>

    return rows.map(row => ({
      id: row.id,
      connection: row.connection,
      queue: row.queue,
      payload: row.payload,
      exception: row.exception,
      failed_at: new Date(row.failed_at),
    }))
  }

  async find(id: string): Promise<FailedJob | null> {
    const row = this.db.query(
      `SELECT id, connection, queue, payload, exception, failed_at FROM ${this.table} WHERE id = ?`,
    ).get(id) as { id: string, connection: string, queue: string, payload: string, exception: string, failed_at: number } | null

    if (!row) return null
    return {
      id: row.id,
      connection: row.connection,
      queue: row.queue,
      payload: row.payload,
      exception: row.exception,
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

  async count(): Promise<number> {
    const row = this.db.query(`SELECT COUNT(*) as total FROM ${this.table}`).get() as { total: number } | null
    return row?.total ?? 0
  }
}
