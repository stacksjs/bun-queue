# @stacksjs/bun-queue-dashboard

A real-time monitoring dashboard for [bun-queue](https://github.com/stacksjs/bun-queue), built with stx: queues, jobs, batches, job groups, dependency graphs and metrics, live over a WebSocket.

## Usage

```bash
bunx @stacksjs/bun-queue-dashboard
```

| Option | Default | |
|---|---|---|
| `--port <number>` | `4400` | Dashboard port |
| `--broadcast-port <number>` | `6001` | WebSocket port |
| `--redis <host:port>` | `127.0.0.1:6379` | Redis connection |
| `--redis-password <pass>` | | Redis password |
| `--redis-db <number>` | `0` | Redis database |
| `--prefix <string>` | `queue` | Queue key prefix |
| `--queues <names>` | all | Comma-separated queue names; discovered when omitted |

## In your own server

```ts
import { dashboardRequestHandlers, serveDashboard } from '@stacksjs/bun-queue-dashboard'

await serveDashboard({ port: 4400, queues: [emails, payments] })
```

`serveDashboard` runs the whole dashboard over the queues you pass (or a `queueManager`); `dashboardRequestHandlers(config)` returns only its JSON API (`routes` and an `onRequest` hook for the id routes) to mount in a server of your own.

## License

MIT
