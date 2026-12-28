import { describe, expect, it } from 'bun:test'
import { parseArgs } from '../src/cli'
import { buildRedisUrl } from '../src/source'

const redisUrl = (argv: string[], env: Record<string, string> = {}): string => buildRedisUrl(parseArgs(argv, env).config.redis)

describe('dashboard arguments', () => {
  it('reads every kind of option', () => {
    const { config } = parseArgs(['-p', '8080', '--host=::1', '--no-ws', '--prefix', 'app', '--queues', 'emails, billing'], {})
    expect(config).toEqual({
      port: 8080,
      host: '::1',
      broadcastPort: false,
      redis: { prefix: 'app', queues: ['emails', 'billing'], url: undefined },
    })
    expect(parseArgs(['--help'], {}).help).toBe(true)
    expect(parseArgs(['--demo'], {}).config).toEqual({ demo: true })
    expect(parseArgs(['--demo', '--read-only'], {}).config).toEqual({ demo: true, readOnly: true })
  })

  it('rejects what it does not understand', () => {
    for (const argv of [['--prot', '1'], ['emails'], ['--demo=yes'], ['--port'], ['--port', 'x'], ['--port', '70000'], ['--port', '80x'], ['--redis-db', '-1'], ['--redis', '[::1']]) {
      expect(() => parseArgs(argv, {})).toThrow(/Unknown option|Missing value|Invalid value/)
    }
  })

  it('builds the Redis URL from its parts', () => {
    expect(redisUrl([])).toBe('redis://127.0.0.1:6379')
    expect(redisUrl(['--redis', '[::1]:6380'])).toBe('redis://[::1]:6380')
    const special = new URL(redisUrl(['--redis', 'cache', '--redis-password', 'p@ss:word/1#2%', '--redis-db', '3']))
    expect(decodeURIComponent(special.password)).toBe('p@ss:word/1#2%')
    expect(special.host + special.pathname).toBe('cache/3')
  })

  it('lets options replace parts of REDIS_URL', () => {
    const env = { REDIS_URL: 'rediss://:old@cache:6380/1' }
    expect(redisUrl([], { ...env, REDIS_PASSWORD: 'other' })).toBe('rediss://:old@cache:6380/1')
    expect(redisUrl(['--redis-db', '4', '--redis-password', 'new'], env)).toBe('rediss://:new@cache:6380/4')
    expect(redisUrl([], { REDIS_URL: 'redis://cache', REDIS_PASSWORD: 'secret' })).toBe('redis://:secret@cache')
  })

  it('never turns an incomplete login into none', () => {
    expect(parseArgs(['--auth-pass', 'secret'], {}).config.auth).toEqual({ enabled: true, username: 'admin', password: 'secret' })
    expect(() => parseArgs(['--auth-pass', ''], {})).toThrow('Missing value for --auth-pass')
    expect(() => parseArgs(['--auth-user', 'ops'], {})).toThrow('No dashboard password')
    expect(() => parseArgs([], { DASHBOARD_AUTH_PASS: '' })).toThrow('No dashboard password')
  })
})
