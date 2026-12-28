import type { QueueConnectionConfig, QueueDriverName, QueueManagerConfig } from './types'
import { RedisClient } from 'bun'
import { Database } from 'bun:sqlite'
import { config as globalConfig, withGlobalConfig } from './config'
import { MemoryStore } from './drivers/memory-client'
import { createLogger } from './logger'
import { Queue } from './queue'
import { hasExternalClient, resolveRedisUrl } from './utils'

export interface QueueConnection {
  name: string
  config: QueueConnectionConfig
  queues: Map<string, Queue<any>>
  queue: <T = any>(name?: string) => Queue<T>
  close: () => Promise<void>
}

/** One connection per driver. Each takes its settings from the global configuration. */
function createDefaultManagerConfig(): QueueManagerConfig {
  const connections: Record<QueueDriverName, QueueConnectionConfig> = {
    redis: { driver: 'redis' },
    dragonfly: { driver: 'dragonfly' },
    valkey: { driver: 'valkey' },
    memory: { driver: 'memory' },
    database: { driver: 'database', table: globalConfig.database?.table ?? globalConfig.table ?? 'bun_queue_kv' },
  }
  return { default: globalConfig.driver || 'redis', connections }
}

export class QueueManager {
  private readonly connections = new Map<string, QueueConnection>()
  private readonly config: QueueManagerConfig
  private readonly logger = createLogger('manager')

  constructor(config?: QueueManagerConfig) {
    const defaults = createDefaultManagerConfig()
    this.config = {
      default: config?.default || defaults.default || 'redis',
      connections: {
        ...defaults.connections,
        ...config?.connections,
      },
      failed: config?.failed,
      batching: config?.batching,
    }
    const defaultConn = this.config.connections?.[this.config.default || 'redis']
    const logLevel = defaultConn?.logLevel ?? globalConfig.logLevel
    if (logLevel) {
      this.logger.setLevel(logLevel)
    }
  }

  getConfig(): QueueManagerConfig {
    return this.config
  }

  /**
   * Get or create a named queue connection.
   */
  connection(name?: string): QueueConnection {
    const connectionName = name || this.config.default || 'redis'

    if (this.connections.has(connectionName)) {
      return this.connections.get(connectionName)!
    }

    const connectionConfig = this.config.connections?.[connectionName]
    if (!connectionConfig) {
      throw new Error(`Queue connection "${connectionName}" not configured`)
    }

    const connection = this.createConnection(connectionName, connectionConfig)
    this.connections.set(connectionName, connection)
    return connection
  }

  private createConnection(name: string, options: QueueConnectionConfig): QueueConnection {
    const rawConfig = withGlobalConfig(options) as QueueConnectionConfig
    // `mergeOptions()` adds the global ones when a job is added
    rawConfig.defaultJobOptions = options.defaultJobOptions
    const queues = new Map<string, Queue<any>>()
    let sharedDb: Database | null = null
    let sharedRedisClient: RedisClient | null = null

    let connectionConfig: QueueConnectionConfig = { ...rawConfig }
    if (rawConfig.driver === 'memory' && !rawConfig.memory?.store) {
      connectionConfig = { ...rawConfig, memory: { store: new MemoryStore() } }
    }
    else if (rawConfig.driver === 'database' && !rawConfig.database?.db) {
      const dbPath = rawConfig.database?.path || ':memory:'
      sharedDb = new Database(dbPath)
      if (dbPath !== ':memory:') {
        sharedDb.run('PRAGMA journal_mode = WAL;')
        sharedDb.run('PRAGMA synchronous = NORMAL;')
      }
      sharedDb.run('PRAGMA busy_timeout = 5000;')
      connectionConfig = {
        ...rawConfig,
        database: {
          ...rawConfig.database,
          path: dbPath,
          table: rawConfig.database?.table || rawConfig.table,
          db: sharedDb,
        },
      }
    }
    else if (
      (rawConfig.driver === 'redis' || rawConfig.driver === 'dragonfly' || rawConfig.driver === 'valkey')
      && !hasExternalClient(rawConfig)
    ) {
      // Share a single TCP RedisClient across all queues on this connection
      sharedRedisClient = new RedisClient(resolveRedisUrl(rawConfig))
      connectionConfig = {
        ...rawConfig,
        [rawConfig.driver]: {
          ...(rawConfig[rawConfig.driver] || {}),
          client: sharedRedisClient,
        },
      }
    }

    return {
      name,
      config: connectionConfig,
      queues,
      queue: <T = any>(queueName = 'default'): Queue<T> => {
        const existing = queues.get(queueName)
        if (existing && existing.isClosed()) {
          queues.delete(queueName)
        }
        if (!queues.has(queueName)) {
          const q = new Queue<T>(queueName, connectionConfig)
          queues.set(queueName, q)
          managers.set(q, this)
        }
        return queues.get(queueName) as Queue<T>
      },
      close: async (): Promise<void> => {
        const list = Array.from(queues.values())
        queues.clear()
        await Promise.allSettled(list.map(q => q.close()))
        if (sharedRedisClient) {
          try {
            sharedRedisClient.close()
          }
          catch {
            // Ignore already-closed Redis client
          }
          sharedRedisClient = null
        }
        if (sharedDb) {
          try {
            sharedDb.close()
          }
          catch {
            // Ignore already-closed SQLite handle
          }
          sharedDb = null
        }
      },
    }
  }

  queue<T = any>(name = 'default', connection?: string): Queue<T> {
    return this.connection(connection).queue<T>(name)
  }

  getDefaultConnection(): string {
    return this.config.default || 'redis'
  }

  setDefaultConnection(name: string): void {
    if (!this.config.connections?.[name]) {
      throw new Error(`Queue connection "${name}" not configured`)
    }
    this.config.default = name
  }

  /**
   * Add or replace a connection configuration, closing & evicting any stale cached connection.
   */
  async addConnection(name: string, config: QueueConnectionConfig): Promise<void> {
    if (this.connections.has(name)) {
      const existing = this.connections.get(name)!
      this.connections.delete(name)
      await existing.close()
    }
    if (!this.config.connections) {
      this.config.connections = {}
    }
    this.config.connections[name] = config
  }

  /**
   * Remove a connection and cleanly close all queues opened on it.
   */
  async removeConnection(name: string): Promise<void> {
    const existing = this.connections.get(name)
    if (existing) {
      this.connections.delete(name)
      await existing.close()
    }

    if (this.config.connections) {
      delete this.config.connections[name]
    }

    if (this.config.default === name) {
      const remaining = Object.keys(this.config.connections || {})
      this.config.default = remaining[0] || 'redis'
    }
  }

  getConnections(): string[] {
    return Object.keys(this.config.connections || {})
  }

  /**
   * Return already-initialized connections without lazily creating unused ones.
   */
  getActiveConnections(): QueueConnection[] {
    return Array.from(this.connections.values())
  }

  async close(): Promise<void> {
    const active = Array.from(this.connections.values())
    this.connections.clear()
    await Promise.allSettled(active.map(c => c.close()))
    this.logger.info('All queue connections closed')
  }

  async closeAll(): Promise<void> {
    return this.close()
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close()
  }
}

let globalQueueManager: QueueManager | null = null

const managers = new WeakMap<Queue<any>, QueueManager>()

/**
 * The queue that `connection` and `name` stand for in a job that `near` ran: from the manager
 * that `near` belongs to, or else the global one.
 */
export function findRelatedQueue(near: Queue<any>, connection: string | undefined, name: string): Queue<any> {
  const manager = managers.get(near)
  if (!manager && name === near.name) return near
  return (manager ?? getQueueManager()).connection(connection).queue(name)
}

/**
 * A manager for a worker that was given its own configuration. Jobs that it runs dispatch others
 * through the global manager, so this becomes that one unless the application has set one up.
 */
export function createWorkerManager(config: QueueManagerConfig): QueueManager {
  const manager = new QueueManager(config)
  globalQueueManager ??= manager
  return manager
}

/**
 * The manager that `dispatch()` and the job helpers use. With a configuration, it is replaced and
 * the connections of the previous one are closed.
 */
export function getQueueManager(config?: QueueManagerConfig): QueueManager {
  if (!globalQueueManager) {
    globalQueueManager = new QueueManager(config)
  }
  else if (config) {
    // Gracefully close previous global manager before replacing to avoid leaking connections/timers
    const prev = globalQueueManager
    globalQueueManager = new QueueManager(config)
    void prev.close().catch(() => {})
  }
  return globalQueueManager
}

export function setQueueManager(manager: QueueManager): void {
  const prev = globalQueueManager
  globalQueueManager = manager
  if (prev && prev !== manager) {
    void prev.close().catch(() => {})
  }
}

export async function closeQueueManager(): Promise<void> {
  if (globalQueueManager) {
    const mgr = globalQueueManager
    globalQueueManager = null
    await mgr.close()
  }
}
