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

// Active config object shared across synchronous readers; updated when `getConfig()`
// loads a user `queue.config.ts` file or when `setConfig()` is called.
export const config: QueueConfig = {
  ...defaultConfig,
  defaultJobOptions: { ...defaultConfig.defaultJobOptions },
  metrics: defaultConfig.metrics ? { ...defaultConfig.metrics } : undefined,
}

let _configPromise: Promise<QueueConfig> | null = null
let _explicitOverrides: Partial<QueueConfig> = {}

function applyConfigMerge(target: QueueConfig, overrides: Partial<QueueConfig>): void {
  if (overrides.defaultJobOptions) {
    target.defaultJobOptions = {
      ...target.defaultJobOptions,
      ...overrides.defaultJobOptions,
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
  const { defaultJobOptions: _djo, metrics: _m, cleanup: _c, ...rest } = overrides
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
    defaultJobOptions: { ...defaultConfig.defaultJobOptions },
    metrics: defaultConfig.metrics ? { ...defaultConfig.metrics } : undefined,
  })
  return config
}
