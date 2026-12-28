import type { QueueConfig } from './types'
import { loadConfig } from 'bunfig'

const defaultConfig: QueueConfig = {
  verbose: true,
  logLevel: 'info',
  prefix: 'queue',
  defaultJobOptions: {
    attempts: 3,
    removeOnComplete: false,
    removeOnFail: false,
    backoff: {
      type: 'exponential',
      delay: 1000,
    },
    keepJobs: false,
  },
  metrics: {
    enabled: true,
    collectInterval: 30000,
  },
  stalledJobCheckInterval: 30000,
  maxStalledJobRetries: 3,
  stalledThreshold: 30000,
}

function cloneDefaultJobOptions(): QueueConfig['defaultJobOptions'] {
  const base = defaultConfig.defaultJobOptions!
  return {
    ...base,
    backoff: base.backoff && !Array.isArray(base.backoff) ? { ...base.backoff } : base.backoff,
  }
}

// Active config object shared across synchronous readers; updated when `getConfig()`
// loads a user `queue.config.ts` file or when `setConfig()` is called.
export const config: QueueConfig = {
  ...defaultConfig,
  defaultJobOptions: cloneDefaultJobOptions(),
  metrics: defaultConfig.metrics ? { ...defaultConfig.metrics } : undefined,
}

let _configPromise: Promise<QueueConfig> | null = null
let _explicitOverrides: Partial<QueueConfig> = {}

function applyConfigMerge(target: QueueConfig, overrides: Partial<QueueConfig>): void {
  if (overrides.defaultJobOptions) {
    const prevBackoff = target.defaultJobOptions?.backoff
    const nextBackoff = overrides.defaultJobOptions.backoff
    const mergedBackoff = nextBackoff !== undefined
      ? (Array.isArray(nextBackoff)
          ? [...nextBackoff]
          : (prevBackoff && !Array.isArray(prevBackoff) ? { ...prevBackoff, ...nextBackoff } : { ...nextBackoff }))
      : prevBackoff
    target.defaultJobOptions = {
      ...target.defaultJobOptions,
      ...overrides.defaultJobOptions,
      ...(mergedBackoff !== undefined ? { backoff: mergedBackoff } : {}),
    }
  }
  if (overrides.metrics) {
    target.metrics = {
      ...(target.metrics || { enabled: false }),
      ...overrides.metrics,
    }
  }
  if (overrides.cleanup) {
    target.cleanup = {
      ...target.cleanup,
      ...overrides.cleanup,
    }
  }
  if (overrides.redis) {
    target.redis = { ...target.redis, ...overrides.redis }
  }
  if (overrides.dragonfly) {
    target.dragonfly = { ...target.dragonfly, ...overrides.dragonfly }
  }
  if (overrides.valkey) {
    target.valkey = { ...target.valkey, ...overrides.valkey }
  }
  if (overrides.database) {
    target.database = { ...target.database, ...overrides.database }
  }
  if (overrides.horizontalScaling) {
    target.horizontalScaling = {
      ...target.horizontalScaling,
      ...overrides.horizontalScaling,
      leaderElection: overrides.horizontalScaling.leaderElection
        ? { ...target.horizontalScaling?.leaderElection, ...overrides.horizontalScaling.leaderElection }
        : target.horizontalScaling?.leaderElection,
      workCoordination: overrides.horizontalScaling.workCoordination
        ? { ...target.horizontalScaling?.workCoordination, ...overrides.horizontalScaling.workCoordination }
        : target.horizontalScaling?.workCoordination,
    }
  }
  const {
    defaultJobOptions: _djo,
    metrics: _m,
    cleanup: _c,
    redis: _r,
    dragonfly: _df,
    valkey: _v,
    database: _db,
    horizontalScaling: _hs,
    ...rest
  } = overrides
  Object.assign(target, rest)
}

/**
 * Load unified configuration using `bunfig` (deduplicated across concurrent callers)
 * and synchronize the loaded values into the exported `config` object while
 * preserving any programmatic `setConfig()` overrides.
 */
export async function getConfig(): Promise<QueueConfig> {
  if (!_configPromise) {
    _configPromise = loadConfig({
      name: 'queue',
      defaultConfig,
    }).then((loaded) => {
      applyConfigMerge(config, loaded)
      // Re-apply programmatic overrides so getConfig() never clobbers setConfig()
      if (Object.keys(_explicitOverrides).length > 0) {
        applyConfigMerge(config, _explicitOverrides)
      }
      return config
    }).catch((err) => {
      _configPromise = null
      throw err
    })
  }
  return _configPromise
}

/**
 * Programmatically merge overrides into the active queue configuration.
 */
export function setConfig(overrides: Partial<QueueConfig>): QueueConfig {
  applyConfigMerge(_explicitOverrides, overrides)
  applyConfigMerge(config, overrides)
  return config
}

/**
 * Reset configuration and cached bunfig promise back to defaults (useful for tests).
 */
export function resetConfig(): QueueConfig {
  _configPromise = null
  _explicitOverrides = {}
  for (const key of Object.keys(config)) {
    delete (config as Record<string, unknown>)[key]
  }
  Object.assign(config, {
    ...defaultConfig,
    defaultJobOptions: cloneDefaultJobOptions(),
    metrics: defaultConfig.metrics ? { ...defaultConfig.metrics } : undefined,
  })
  return config
}

const SERVERS = ['redis', 'dragonfly', 'valkey'] as const

function definedEntries<T extends object>(value: T | undefined): Partial<T> {
  return Object.fromEntries(Object.entries(value ?? {}).filter(([, v]) => v !== undefined)) as Partial<T>
}

/**
 * Complete the options of a queue with the active configuration. Options win over it, setting by
 * setting, but the place where the data is belongs together: a queue with its own server, file or
 * store uses nothing of the configured one.
 */
export function withGlobalConfig(options: QueueConfig = {}): QueueConfig {
  const own = definedEntries(options) as QueueConfig
  const base: QueueConfig = { ...config }

  if (SERVERS.some(server => own[server]?.url || own[server]?.client)) {
    for (const server of SERVERS) delete base[server]
    delete base.driver
  }
  if (own.database?.path !== undefined || own.database?.db) {
    base.database = { table: base.database?.table }
  }

  const merged: QueueConfig = { ...base, ...own }
  for (const key of ['metrics', 'cleanup', 'hooks', 'defaultDeadLetterOptions'] as const) {
    if (base[key] && own[key]) Object.assign(merged, { [key]: { ...base[key], ...definedEntries<object>(own[key]) } })
  }
  for (const server of SERVERS) {
    if (base[server] || own[server]) merged[server] = { ...base[server], ...definedEntries(own[server]) }
  }
  if (base.database || own.database) {
    merged.database = {
      ...base.database,
      ...definedEntries(own.database),
      table: own.database?.table ?? own.table ?? base.database?.table ?? base.table,
    }
  }
  if (base.horizontalScaling && own.horizontalScaling) {
    merged.horizontalScaling = {
      ...base.horizontalScaling,
      ...definedEntries(own.horizontalScaling),
      leaderElection: { ...base.horizontalScaling.leaderElection, ...definedEntries(own.horizontalScaling.leaderElection) },
      workCoordination: { ...base.horizontalScaling.workCoordination, ...definedEntries(own.horizontalScaling.workCoordination) },
    }
  }
  return merged
}
