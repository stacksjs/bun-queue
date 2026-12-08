import { afterEach, describe, expect, it } from 'bun:test'
import { FailedJobManager } from '../src/failed/failed-job-manager'
import { QueueManager } from '../src/queue-manager'
import { resolveRedisUrl } from '../src/utils'

const savedEnv = {
  DRAGONFLY_URL: process.env.DRAGONFLY_URL,
  VALKEY_URL: process.env.VALKEY_URL,
  REDIS_URL: process.env.REDIS_URL,
}

afterEach(() => {
  for (const [key, val] of Object.entries(savedEnv)) {
    if (val === undefined)
      delete process.env[key]
    else
      process.env[key] = val
  }
})

describe('dragonfly and valkey driver support', () => {
  it('resolves connection URLs with dragonfly > valkey > redis precedence', () => {
    delete process.env.DRAGONFLY_URL
    delete process.env.VALKEY_URL
    delete process.env.REDIS_URL

    expect(resolveRedisUrl({})).toBe('redis://localhost:6379')
    expect(resolveRedisUrl({ redis: { url: 'redis://127.0.0.1:6379' } })).toBe('redis://127.0.0.1:6379')
    expect(resolveRedisUrl({
      redis: { url: 'redis://127.0.0.1:6379' },
      valkey: { url: 'redis://127.0.0.1:6380' },
    })).toBe('redis://127.0.0.1:6380')
    expect(resolveRedisUrl({
      redis: { url: 'redis://127.0.0.1:6379' },
      dragonfly: { url: 'redis://127.0.0.1:6381' },
    })).toBe('redis://127.0.0.1:6381')
  })

  it('reads DRAGONFLY_URL and VALKEY_URL from environment when config URL is omitted', () => {
    process.env.REDIS_URL = 'redis://redis-host:6379'
    expect(resolveRedisUrl({})).toBe('redis://redis-host:6379')

    process.env.VALKEY_URL = 'redis://valkey-host:6379'
    expect(resolveRedisUrl({})).toBe('redis://valkey-host:6379')

    process.env.DRAGONFLY_URL = 'redis://dragonfly-host:6379'
    expect(resolveRedisUrl({})).toBe('redis://dragonfly-host:6379')
  })

  it('registers dragonfly and valkey connections on QueueManager by default', () => {
    const manager = new QueueManager({ default: 'dragonfly' })
    expect(manager.getDefaultConnection()).toBe('dragonfly')
    expect(manager.getConnections()).toContain('dragonfly')
    expect(manager.getConnections()).toContain('valkey')
    expect(manager.getConnections()).toContain('redis')
    expect(manager.connection('dragonfly').config.driver).toBe('dragonfly')
    expect(manager.connection('valkey').config.driver).toBe('valkey')
  })

  it('accepts dragonfly and valkey drivers in FailedJobManager', () => {
    expect(() => new FailedJobManager('dragonfly', { prefix: 'app:failed' })).not.toThrow()
    expect(() => new FailedJobManager('valkey', { prefix: 'app:failed' })).not.toThrow()
  })
})
