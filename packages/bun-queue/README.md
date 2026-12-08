# @stacksjs/bun-queue

A high-performance job queue built for Bun with native support for **Redis**, **Valkey**, **Dragonfly**, **SQLite (`database`)**, and **in-memory (`memory`)** backends.

## Installation

```bash
bun add @stacksjs/bun-queue
```

## Quick Start

```typescript
import { Queue } from '@stacksjs/bun-queue'

// Supports 'redis' (default), 'valkey', 'dragonfly', 'database' (SQLite), or 'memory'
const emailQueue = new Queue<{ to: string, subject: string }>('emails', {
  driver: 'memory',
})

// Process jobs with concurrency and cooperative AbortSignal cancellation
emailQueue.process(4, async (job, signal) => {
  if (signal?.aborted) throw new Error('Cancelled')
  await job.log(`Sending email to ${job.data.to}`)
  await job.updateProgress(100)
  return { delivered: true }
})

// Enqueue single or bulk jobs
const job = await emailQueue.add(
  { to: 'user@example.com', subject: 'Welcome!' },
  { attempts: 3, backoff: { type: 'exponential', delay: 1000, jitter: 0.2 }, priority: 5 },
)

const result = await job.waitUntilFinished(5000)
console.log('Result:', result)

await emailQueue.close()
```

## Highlights

- **5 Drivers**: `redis`, `valkey`, `dragonfly`, `database` (WAL-mode SQLite with prepared statements), and `memory` (`CircularDeque` + lazily-sorted ZSET).
- **Atomic Lua Scripts**: All state transitions, lease fencing, rate limiting, dependency unblocking, and `promoteAndClaim` execute atomically with full parity across Redis and local drivers.
- **High Throughput**: Bounded microtask waking (`100k+` worker ops/sec, `435k+` bulk enqueue ops/sec in-memory).
- **Rich Job Lifecycle**: `addBulk()`, native `priority`, delayed jobs, `AbortSignal` on timeout/lease-loss/shutdown, `job.log()`/`getLogs()`, `updateData()`, `getState()`, `getDependencyValues()`, `waitUntilFinished()`, `onDependencyFail` (`wait | fail | ignore`), `drain()`, `obliterate()`, and Redis Cluster `clusterHashTags`.
- **Laravel-style High-Level API**: `JobBase`, `registerJob()` / `registerHandler()`, `dispatchChain()`, `Bus.batch()` (`.onSuccess()` / `.onFailure()` / `.onFinally()`), `FailedJobManager`, and composable middleware (`RateLimitMiddleware`, `WithoutOverlappingMiddleware`, `CircuitBreakerMiddleware`, `LoggingMiddleware`, `SkipIfBatchCancelledMiddleware`, `UniqueJobMiddleware`, `ThrottlesExceptionsMiddleware`).
- **Scheduling & Reliability**: Timezone- & DST-aware `CronScheduler` (with `@daily`/`@hourly`/`@weekly`/`@monthly` macros, named days/months, pause/resume/list), `DeadLetterQueue`, `DistributedLock`, `LeaderElection`, `WorkCoordinator`, and `Metrics` with latency quantiles (`p50`/`p95`/`p99`) and `toPrometheus()` export.
- **Full CLI**: `bun-queue work`, `ping`, `status`, `pause`, `resume`, `empty`, `jobs`, `inspect`, `dlq`, `cron`, `metrics --prometheus`, `failed`, `retry`, `forget`, `flush`.

## License

MIT
