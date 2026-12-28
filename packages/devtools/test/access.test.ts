import type { DashboardConfig } from '../src/types'
import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { resolveConfig, resolveWsUrl } from '../src/api'
import { getClientUrl, getForwardedIp, isAllowedHost } from '../src/request-origin'
import { type DashboardServerHandle, serveDashboard } from '../src/serve-dashboard'

const handles: DashboardServerHandle[] = []
afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.close()
})

async function statusFor(config: DashboardConfig, headers: Record<string, string>, path = '/api/queues'): Promise<number> {
  const handle = await serveDashboard({ port: 0, queues: [], ...config })
  handles.push(handle)
  return (await fetch(`http://127.0.0.1:${handle.port}${path}`, { headers })).status
}

describe('host names', () => {
  it('refuses a domain that was pointed at the dashboard', async () => {
    const evil = { Host: 'evil.example' }
    expect(await statusFor({}, evil)).toBe(403)
    expect(await statusFor({}, evil, '/')).toBe(403)
    expect(await statusFor({}, { ...evil, 'Upgrade': 'websocket', 'Connection': 'Upgrade', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version': '13' }, '/ws')).toBe(403)
    // The page can set this header itself
    expect(await statusFor({ trustProxy: true }, { ...evil, 'X-Forwarded-Host': 'localhost' })).toBe(403)
    // Health checks come from anywhere and reveal nothing
    expect(await statusFor({}, evil, '/healthz')).toBe(200)
  })

  it('accepts addresses, localhost and configured domains', async () => {
    expect(await statusFor({}, { Host: 'localhost:4400' })).toBe(200)
    expect(await statusFor({}, { Host: '192.168.1.5:4400' })).toBe(200)
    expect(await statusFor({ allowedHosts: ['queues.example.com'] }, { Host: 'queues.example.com' })).toBe(200)

    expect(isAllowedHost('[::1]')).toBe(true)
    expect(isAllowedHost('a.example.com', ['.example.com'])).toBe(true)
    expect(isAllowedHost('Example.com.', ['.example.com'])).toBe(true)
    expect(isAllowedHost('badexample.com', ['.example.com'])).toBe(false)
    expect(isAllowedHost('anything', ['*'])).toBe(true)
    expect(isAllowedHost('127.0.0.1.evil.example')).toBe(false)
  })

  it('leaves the choice to the login unless domains are configured', async () => {
    const auth = { enabled: true, username: 'ops', password: 'secret' }
    const headers = { Host: 'queues.example.com', Authorization: `Basic ${btoa('ops:secret')}` }
    expect(await statusFor({ auth }, headers)).toBe(200)
    expect(await statusFor({ auth, allowedHosts: ['other.example.com'] }, headers)).toBe(403)
  })
})

describe('proxies', () => {
  it('believes only what trusted proxies added', () => {
    // The client sent "1.1.1.1" itself, the proxy appended where the request came from
    expect(getForwardedIp('1.1.1.1, 9.9.9.9', true)).toBe('9.9.9.9')
    expect(getForwardedIp('1.1.1.1, 9.9.9.9, 10.0.0.2', ['10.0.0.1', '10.0.0.2'])).toBe('9.9.9.9')
    expect(getForwardedIp('::ffff:10.0.0.2', ['10.0.0.2'])).toBe('10.0.0.2')
    expect(getForwardedIp('not an address', true)).toBeNull()
    expect(getForwardedIp(null, true)).toBeNull()
  })

  it('takes over the address the client used', () => {
    const req = new Request('http://dashboard:4400/x', { headers: { 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'queues.example.com' } })
    expect(getClientUrl(req, true).origin).toBe('https://queues.example.com')
    expect(getClientUrl(req, false).origin).toBe('http://dashboard:4400')
    expect(resolveWsUrl(req, resolveConfig({ trustProxy: true }))).toBe('wss://queues.example.com/ws')
  })
})

it('names an address for WebSockets that can be connected to', () => {
  const lan = new Request('http://192.168.1.5:4400/api/config')
  expect(resolveWsUrl(lan, resolveConfig({ host: '0.0.0.0', broadcastPort: 6001 }))).toBe('ws://192.168.1.5:6001/ws')
  expect(resolveWsUrl(undefined, resolveConfig({ host: '::' }))).toBe('ws://localhost:4400/ws')
  expect(resolveWsUrl(undefined, resolveConfig({ host: '::1' }))).toBe('ws://[::1]:4400/ws')
})

it('warns when anyone on the network can use the dashboard', async () => {
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  try {
    await statusFor({}, {})
    expect(warn).not.toHaveBeenCalled()
    await statusFor({ host: '0.0.0.0' }, {})
    expect(warn).toHaveBeenCalledTimes(1)
  }
  finally {
    warn.mockRestore()
  }
})
