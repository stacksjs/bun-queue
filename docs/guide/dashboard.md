# Monitoring Dashboard

`@stacksjs/bun-queue-dashboard` provides a real-time monitoring and operations UI for `bun-queue` over a single HTTP + WebSocket port.

## Quick Start (CLI)

```bash
bunx @stacksjs/bun-queue-dashboard --redis 127.0.0.1:6379 --port 4400
```

This shows every queue in Redis, including ones created later. To look around without Redis, start it with `--demo`.

Enable HTTP Basic Auth (recommended whenever binding beyond localhost):

```bash
DASHBOARD_AUTH_USER=admin DASHBOARD_AUTH_PASS='strong-secret' \
  bunx @stacksjs/bun-queue-dashboard --host 0.0.0.0 --port 4400
```

## Programmatic Usage

Embed the dashboard directly inside your Bun application:

```typescript
import { Queue } from '@stacksjs/bun-queue'
import { serveDashboard } from '@stacksjs/bun-queue-dashboard'

const emails = new Queue('emails', { driver: 'memory' })

const handle = await serveDashboard({
  port: 4400,
  host: '127.0.0.1',
  queues: [emails],
  auth: {
    enabled: true,
    username: 'admin',
    password: process.env.DASHBOARD_AUTH_PASS!,
  },
})

console.log(`Dashboard ready at http://${handle.host}:${handle.port} (WS: ${handle.wsUrl})`)

// Graceful shutdown
process.once('SIGINT', async () => {
  await handle.close()
  await emails.close()
  process.exit(0)
})
```

To show the queues of other processes, pass a Redis connection instead of `queues`:

```typescript
await serveDashboard({ redis: { url: process.env.REDIS_URL, prefix: 'queue' } })
```

Live updates arrive from every process that uses the queues, unless it sets `publishEvents: false`.

## Access

Without a login, the dashboard answers only to IP addresses, `localhost` and the configured `host`. Otherwise a website could point its own domain at the dashboard and read it through your browser. To open it under a domain without a login, list the domain in `allowedHosts` (`'.example.com'` includes subdomains).

Behind a reverse proxy, set `trustProxy` to the addresses of your proxies, or to `true` if there is exactly one. The client address used for rate limits is the last one in `X-Forwarded-For` that is not one of them.

## Read-Only

To let others look without being able to change anything, start the dashboard with `--read-only`, or set `readOnly: true`. The server then refuses every change, and the pages show no buttons for them. The data of jobs stays visible.

```bash
bunx @stacksjs/bun-queue-dashboard --read-only
```

## Features

- **Single-port HTTP + WebSocket (`/ws`)** with automatic `ws:` / `wss:` protocol detection and short-lived WS auth tokens.
- **Security hardening**: constant-time Basic Auth, same-origin CSRF protection, WebSocket origin validation, sliding-window rate limiting, and defense-in-depth security headers (`X-Frame-Options`, `CSP`, `nosniff`, `Cache-Control: no-store` on `/api/*`).
- **Operational controls**: Pause/Resume/Empty/Clean queues, enqueue new jobs via JSON modal, retry or delete selected jobs, retry all failed ones, Dead Letter Queue republish (one or all) and clear (`/dlq`), Cron Schedule pause/resume/unschedule (`/schedules`), interactive D3 dependency graph (`/dependencies`), and Prometheus-backed latency/throughput metrics (`/metrics`).
