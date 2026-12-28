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
- **Fast**: Workers are told about new jobs instead of polling Redis, and adding and finishing jobs stays fast however many there are. `bun run bench` in the repository measures it on your machine.
- **Rich Job Lifecycle**: `addBulk()`, `getJobsBatch()`, native `priority`, delayed jobs, `AbortSignal` on timeout/lease-loss/cancel/shutdown, `queue.cancelJob()`, `job.log()`/`getLogs()`, `updateData()`, `getState()`, `getDependencyValues()`, `getChildrenValues()`, `waitUntilFinished()`, `onDependencyFail` (`wait | fail | ignore`), `drain()`, `obliterate()`, and Redis Cluster `clusterHashTags`.
- **Enterprise Guardrails & Observability**: `Symbol.asyncDispose` (`await using`), TTL deduplication/throttling/debouncing (`deduplication`), job expiration deadlines (`ttl`/`expiresAt`), backpressure (`maxQueueSize` + `reject`/`dropOldest`), OpenTelemetry `hooks` + W3C `traceparent`/`tracestate` propagation, and `FlowProducer` job trees.
- **Laravel-style High-Level API**: `JobBase`, `registerJob()` / `registerHandler()`, `dispatchChain()`, `Bus.batch()` (`.onSuccess()` / `.onFailure()` / `.onFinally()` / `.withConcurrency()`), `FailedJobManager`, and composable middleware (`RateLimitMiddleware`, `WithoutOverlappingMiddleware`, `CircuitBreakerMiddleware`, `LoggingMiddleware`, `SkipIfBatchCancelledMiddleware`, `UniqueJobMiddleware`, `ThrottlesExceptionsMiddleware`).
- **Scheduling & Reliability**: Timezone- & DST-aware `CronScheduler` (with `@daily`/`@hourly`/`@weekly`/`@monthly` macros, named days/months, pause/resume/list/triggerNow), `DeadLetterQueue` (`maxSize`, `ttlSeconds`, `republishAll`, `pruneOlderThan`), `DistributedLock`, `LeaderElection`, `WorkCoordinator`, and `Metrics` with latency quantiles (`p50`/`p95`/`p99`) and `toPrometheus()` export.
- **Full CLI**: `bun-queue work`, `enqueue`, `ping`, `status`, `pause`, `resume`, `drain`, `empty`, `remove`, `jobs`, `inspect`, `dlq` (`list`/`count`/`republish`/`prune`/`clear`), `cron` (`list`/`pause`/`resume`/`trigger`/`unschedule`), `metrics --prometheus`, `failed`, `retry`, `forget`, `flush`.

## License

MIT
