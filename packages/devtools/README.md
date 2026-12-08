# @stacksjs/bun-queue-dashboard

A real-time monitoring and operations dashboard for [`@stacksjs/bun-queue`](https://github.com/stacksjs/bun-queue), built with `stx` over a single non-blocking HTTP + WebSocket port.

## CLI Usage

```bash
bunx @stacksjs/bun-queue-dashboard
```

| Option | Default | Description |
|---|---|---|
| `--port <number>` | `4400` | Dashboard HTTP + WebSocket port |
| `--host <host>` | `127.0.0.1` | Bind host |
| `--broadcast-port <number>` | same port (`/ws`) | Optional separate WebSocket port |
| `--no-ws` | `false` | Disable WebSocket live updates |
| `--redis <host:port\|url>` | `127.0.0.1:6379` | Redis / Valkey / Dragonfly URL or host:port |
| `--redis-password <pass>` | `REDIS_PASSWORD` | Redis password (prefer env var) |
| `--redis-db <number>` | `0` | Redis database index |
| `--prefix <string>` | `queue` | Queue key prefix |
| `--queues <names>` | auto-discover | Comma-separated queue names |
| `--auth-user <user>` | `DASHBOARD_AUTH_USER` | Enable HTTP Basic Auth username |
| `--auth-pass <pass>` | `DASHBOARD_AUTH_PASS` | Enable HTTP Basic Auth password (prefer env var) |

## Programmatic Usage

```typescript
import { dashboardRequestHandlers, serveDashboard } from '@stacksjs/bun-queue-dashboard'

const handle = await serveDashboard({
  port: 4400,
  host: '127.0.0.1',
  queues: [emails, payments],
  auth: { enabled: true, username: 'admin', password: process.env.DASHBOARD_AUTH_PASS! },
})

// Later, shut down cleanly:
await handle.close()
```

- `serveDashboard(config)` starts a non-blocking `Bun.serve` serving all pages (`/`, `/monitoring`, `/metrics`, `/queues`, `/jobs`, `/dlq`, `/schedules`, `/groups`, `/batches`, `/dependencies`), JSON APIs, and the `/ws` WebSocket hub, returning `{ server, port, host, wsUrl, broadcast, close }`.
- `dashboardRequestHandlers(config)` returns `{ routes, onRequest }` for mounting the dashboard JSON API in an existing server.

## License

MIT
