import { isIP } from 'node:net'

const SAFE_HOST = /^[a-z0-9._:[\]-]{1,255}$/i

function firstValue(req: Request, header: string): string {
  return (req.headers.get(header) ?? '').split(',')[0].trim()
}

/** The URL the client used, which behind a trusted proxy is not the one of the request. */
export function getClientUrl(req: Request, trustedProxy: boolean): URL {
  const url = new URL(req.url)
  if (!trustedProxy) return url
  const proto = firstValue(req, 'x-forwarded-proto').toLowerCase()
  const host = firstValue(req, 'x-forwarded-host')
  if (proto === 'http' || proto === 'https') url.protocol = proto
  if (SAFE_HOST.test(host)) {
    // Assigning a host without a port would keep the old port
    url.port = ''
    url.host = host
  }
  return url
}

export function normalizeIp(ip: string): string {
  const trimmed = ip.trim().replace(/^::ffff:(?=\d+\.)/i, '')
  return trimmed === '::1' ? '127.0.0.1' : trimmed
}

export function isLoopbackHost(host: string): boolean {
  const name = host.replace(/^\[|\]$/g, '').toLowerCase()
  const ip = normalizeIp(name)
  return name === 'localhost' || name.endsWith('.localhost') || (isIP(ip) === 4 && ip.startsWith('127.'))
}

/**
 * Whether a request may name this host. A website can point its own domain at the address of
 * the dashboard (DNS rebinding) and then read it like a page of its own, but it cannot do so
 * with an address or `localhost`.
 */
export function isAllowedHost(hostname: string, allowedHosts: string[] = []): boolean {
  const name = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
  if (isIP(name) || isLoopbackHost(name)) return true
  return allowedHosts.some((allowed) => {
    const pattern = allowed.toLowerCase()
    return pattern === '*' || name === pattern || (pattern.startsWith('.') && (name.endsWith(pattern) || name === pattern.slice(1)))
  })
}

/**
 * The address of the client behind trusted proxies. Each proxy appends the address it was
 * called from, so entries are only as good as the proxy that added them: read from the end,
 * skipping known proxies. Anything further left is whatever the client claims.
 */
export function getForwardedIp(forwardedFor: string | null, trustProxy: true | string[]): string | null {
  const hops = (forwardedFor ?? '').split(',').map(normalizeIp).filter(hop => isIP(hop) !== 0)
  const proxies = trustProxy === true ? [] : trustProxy.map(normalizeIp)
  return hops.findLast(hop => !proxies.includes(hop)) ?? hops[0] ?? null
}
