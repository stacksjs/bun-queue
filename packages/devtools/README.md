# @stacksjs/bun-queue-dashboard

A real-time monitoring and operations dashboard for [`@stacksjs/bun-queue`](https://github.com/stacksjs/bun-queue), served over a single non-blocking HTTP + WebSocket port.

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
| `--redis <host:port\|url>` | `REDIS_URL` or `127.0.0.1:6379` | Redis / Valkey / Dragonfly URL or host:port |
| `--redis-password <pass>` | `REDIS_PASSWORD` | Redis password, instead of the one in the URL (prefer env var) |
| `--redis-db <number>` | `0` | Redis database index, instead of the one in the URL |
| `--prefix <string>` | `queue` | Queue key prefix |
| `--queues <names>` | all | Comma-separated queue names. Without it, new queues show up by themselves |
| `--auth-user <user>` | `DASHBOARD_AUTH_USER` or `admin` | HTTP Basic Auth username, needs a password |
| `--auth-pass <pass>` | `DASHBOARD_AUTH_PASS` | Enable HTTP Basic Auth with this password (prefer env var) |
| `--read-only` | `false` | Refuse every change, and hide the buttons for them |
| `--demo` | | Show made-up queues instead of connecting to Redis |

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

`serveDashboard` needs one of these to show:

| Option | Shows |
|---|---|
| `queues: [emails]` | The given `Queue` instances |
| `queueManager: manager` | The queues of a `QueueManager`, including ones created later |
| `redis: { url, prefix, queues }` | The queues stored in Redis, whichever processes use them |
| `demo: true` | Made-up queues with running workers, to try out the dashboard |

With `readOnly: true`, the dashboard shows everything but refuses every change.

- `serveDashboard(config)` starts a non-blocking `Bun.serve` serving all pages (`/`, `/monitoring`, `/metrics`, `/queues`, `/jobs`, `/dlq`, `/schedules`, `/groups`, `/batches`, `/dependencies`), JSON APIs, and the `/ws` WebSocket hub, returning `{ server, port, host, wsUrl, broadcast, close }`.
- `dashboardRequestHandlers(config)` returns `{ routes, onRequest }` for mounting the dashboard JSON API in an existing server. It takes `queues` or `queueManager`; for Redis, pass the `queues` of `await openRedisSource({ url })`.

## License

MIT
