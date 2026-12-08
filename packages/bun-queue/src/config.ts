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

/**
 * Load unified configuration using `bunfig` (deduplicated across concurrent callers)
 * and synchronize the loaded values into the exported `config` object.
 */
export async function getConfig(): Promise<QueueConfig> {
  if (!_configPromise) {
    _configPromise = loadConfig({
      name: 'queue',
      defaultConfig,
    }).then((loaded) => {
      setConfig(loaded)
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
  if (overrides.defaultJobOptions) {
    config.defaultJobOptions = {
      ...config.defaultJobOptions,
      ...overrides.defaultJobOptions,
    }
  }
  if (overrides.metrics) {
    config.metrics = {
      ...(config.metrics || { enabled: false }),
      ...overrides.metrics,
    }
  }
  const { defaultJobOptions: _djo, metrics: _m, ...rest } = overrides
  Object.assign(config, rest)
  return config
}
