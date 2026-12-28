---
title: API Reference
description: Complete API reference for all bun-queue classes, options, and methods.
---

# API Reference

## Queue

Core queue engine supporting `redis` (default), `valkey`, `dragonfly`, `database` (SQLite via `bun:sqlite`), and `memory` drivers. Supports `await using` (`Symbol.asyncDispose`).

```typescript
import { Queue } from '@stacksjs/bun-queue'

await using queue = new Queue<{ email: string }>('emails', {
  driver: 'redis', // 'redis' | 'valkey' | 'dragonfly' | 'database' | 'memory'
  prefix: 'myapp',
  maxQueueSize: 50_000,
  overflowPolicy: 'reject', // 'reject' | 'dropOldest'
  hooks: {
    onBeforeAdd: ({ data, options }) => {},
    onBeforeProcess: ({ job, trace }) => { /* start OTel span using trace?.traceparent */ },
    onAfterProcess: ({ job, result, durationMs }) => {},
    onError: ({ job, error, durationMs }) => {},
  },
})
```

### Methods

```typescript
// Enqueue single or bulk jobs
await queue.add(data: T, options?: JobOptions): Promise<Job<T>>
await queue.addBulk(jobs: Array<{ data: T, options?: JobOptions }>): Promise<Job<T>[]>

// Process jobs with concurrency and cooperative AbortSignal
queue.process(concurrency: number, handler: (job: Job<T>, signal?: AbortSignal) => Promise<any>): void

// Read & batch-fetch jobs
await queue.getJob(jobId: string): Promise<Job<T> | null>
await queue.getJobs(status: JobStatus, start?: number, end?: number): Promise<Job<T>[]>
await queue.getJobsBatch(jobIds: string[]): Promise<Array<Job<T> | null>>
await queue.getJobCounts(): Promise<Record<JobStatus, number>>

// Lifecycle, cancellation & cleanup
await queue.cancelJob(jobId: string, reason?: string): Promise<boolean>
await queue.removeJob(jobId: string, options?: { unlessActive?: boolean }): Promise<boolean>
await queue.retryJob(jobId: string, newArgs?: any[]): Promise<Job<T> | null> // null unless the job has failed
await queue.retryAllFailed(): Promise<number> // how many were retried
await queue.bulkRemove(jobIds: string[]): Promise<number>
await queue.bulkPause(jobIds: string[]): Promise<number>
await queue.bulkResume(jobIds: string[]): Promise<number>
await queue.pause(options?: { waitForActive?: boolean, timeout?: number }): Promise<void>
await queue.resume(): Promise<void>
await queue.isPaused(): Promise<boolean>
await queue.drain(includeDelayed = true): Promise<void> // jobs that have not started; false keeps delayed ones
await queue.clean(graceMs: number, status = 'completed'): Promise<string[]> // jobs in that state for longer than graceMs
await queue.empty(): Promise<void>
await queue.obliterate(options?: { force?: boolean }): Promise<void>

// Rate limiting, locks, cron, DLQ, metrics & health
await queue.isRateLimited(key?: string, data?: T): Promise<{ limited: boolean, resetIn: number }>
await queue.processJobWithLock(jobId: string, handler: (job: Job<T>) => Promise<any>): Promise<any>
await queue.scheduleCron(options: CronJobOptions): Promise<string>
await queue.unscheduleCron(jobId: string): Promise<boolean>
queue.getCronScheduler(): CronScheduler
queue.getDeadLetterQueue(): DeadLetterQueue<T>
await queue.getDeadLetterJobs(start?: number, end?: number): Promise<Job<T>[]>
queue.getLock(): DistributedLock | null
await queue.getMetrics(): Promise<MetricsData | null> // null with `metrics: { enabled: false }`
await queue.getMetricsHistory(options: { range: number, interval: number }): Promise<HistoryPoint[]>
await queue.ping(): Promise<boolean>
await queue.close(options?: { timeout?: number }): Promise<void>

// Know when there may be work, to build your own worker
queue.onWork(listener: () => void): () => void // returns a function that ends it
queue.noticesWork: boolean // false while the queue has to be polled, as with SQLite
```

`queue.process()` keeps the process alive until the queue is closed. `close()` waits for running jobs, for up to `timeout` ms, and puts those that are still running back in the queue.

If `add()` finds a job with the same `jobId` or deduplication id, it returns that job with `job.deduplicated` set to `true`.

To list the queues on a server, also those of other processes:

```typescript
import { getRedisClient, listQueues } from '@stacksjs/bun-queue'

const queues = await listQueues(getRedisClient({ redis: { url: 'redis://localhost:6379' } }), { prefix: 'myapp' })
console.log(queues.map(queue => queue.name))
```

### JobOptions

| Option | Type | Description |
|--------|------|-------------|
| `jobId` | `string` | Custom unique job ID |
| `delay` | `number` | Delay in ms before job becomes eligible |
| `attempts` | `number` | Max processing attempts (default: `3`) |
| `backoff` | `BackoffOptions \| number[]` | `{ type: 'fixed' \| 'exponential', delay: number, jitter?: boolean \| number }` or delay array |
| `priority` | `number` | Higher number = higher priority |
| `lifo` | `boolean` | Push to front of waiting list |
| `timeout` | `number` | Execution timeout in ms (aborts `signal` on timeout) |
| `lease` | `number` | Lease duration override in ms |
| `ttl` | `number` | Relative expiration deadline in ms from enqueue |
| `expiresAt` | `number` | Absolute epoch ms deadline; expired jobs fail with `JobExpiredError` before execution |
| `deduplication` | `JobDeduplicationOptions` | `{ id: string, ttl?: number, extend?: boolean, replace?: boolean }` |
| `dependsOn` | `JobDependency \| JobDependency[]` | Jobs that must complete before this one runs: ids, or `{ id, queue }` for a job in another queue |
| `onDependencyFail` | `'wait' \| 'fail' \| 'ignore'` | What to do when a dependency fails (default: `'wait'`) |
| `removeOnComplete` | `boolean \| number` | Delete on completion or retain last N jobs |
| `removeOnFail` | `boolean \| number` | Delete on failure or retain last N jobs |
| `deadLetter` | `boolean \| DeadLetterQueueOptions` | Per-job DLQ routing override |
| `traceparent` / `tracestate` | `string` | W3C Trace Context headers propagated to workers |

---

## FlowProducer

Create and inspect parent-child dependency job trees across one or more queues. Supports `await using` (`Symbol.asyncDispose`).

```typescript
import { FlowProducer } from '@stacksjs/bun-queue'

await using flow = new FlowProducer({ queueConfig: { driver: 'memory' } })

const tree = await flow.add({
  name: 'publish-report',
  queueName: 'reports',
  data: { reportId: 'q4' },
  children: [
    { name: 'fetch-sales', queueName: 'etl', data: { region: 'us' } },
    { name: 'fetch-sales', queueName: 'etl', data: { region: 'eu' } },
  ],
})

// Inside the parent worker, read all child return values:
// const childResults = await job.getChildrenValues()

const hydrated = await flow.getFlow({ id: tree.job.id, queueName: 'reports' })
```

---

## Job

Represents an individual queued job returned by `queue.add()` or `queue.getJob()`.

```typescript
// Progress, payload & structured logs
await job.updateProgress(progress: number): Promise<void>
await job.updateData(data: T): Promise<boolean>
await job.log(message: string, maxLogs?: number): Promise<void>
await job.getLogs(start?: number, end?: number): Promise<string[]>

// State, dependencies & awaiting completion
await job.getState(): Promise<JobState>
await job.getDependencyValues(): Promise<Record<string, any>>
await job.getChildrenValues(): Promise<Record<string, any>>
await job.waitUntilFinished(timeoutMs?: number, pollIntervalMs?: number): Promise<any>

// Lease & transitions
await job.heartbeat(leaseToken?: string): Promise<boolean> // false once the job was taken back or removed
await job.moveToCompleted(returnvalue?: any, leaseToken?: string): Promise<boolean>
await job.moveToFailed(err: unknown, failedReason?: string, leaseToken?: string): Promise<boolean>
await job.retry(data?: T): Promise<boolean> // false unless the job has failed
await job.remove(): Promise<void>
```

---

## JobBase

Abstract base class for class-based jobs. Register classes with `registerJob(MyJob)` so distributed workers can rehydrate them safely.

```typescript
import { JobBase, registerJob } from '@stacksjs/bun-queue'

class MyJob extends JobBase {
  queue = 'emails'
  tries = 3
  timeout = 30000
  backoff = [1000, 2000, 4000]

  async handle(...args: any[]) {
    // Your job logic
  }

  uniqueId(): string {
    return 'optional-unique-id'
  }
}

registerJob(MyJob)
```

### Properties

| Property | Type | Default | Description |
|----------|------|---------|-------------|
| `queue` | `string` | — | Target queue name |
| `connection` | `string` | — | Target connection |
| `delay` | `number` | — | Delay in ms |
| `tries` | `number` | — | Max attempts. Without it, the queue or worker decides (`3` by default) |
| `timeout` | `number` | — | Timeout in ms |
| `backoff` | `BackoffOptions` | — | Delays in ms (`[1000, 5000]`), or `{ type, delay, jitter }` |
| `maxExceptions` | `number` | — | Max exceptions before terminal failure |
| `middleware` | `JobMiddleware[] \| (() => JobMiddleware[])` | — | Middleware stack |
| `tags` | `string[]` | — | Job tags |
| `failOnTimeout` | `boolean` | — | Fail immediately on timeout |

### Methods

```typescript
// Must implement
abstract handle(...args: any[]): Promise<any> | any

// Dispatch methods
await job.dispatch(...args): Promise<Job<any>>
await job.dispatchSync(...args): Promise<any>
await job.dispatchIf(condition, ...args): Promise<Job<any> | null>
await job.dispatchUnless(condition, ...args): Promise<Job<any> | null>
await job.dispatchAfter(delay, ...args): Promise<Job<any>>

// Fluent configuration
job.onQueue(queue: string): this
job.onConnection(connection: string): this
job.withDelay(delay: number): this
job.withTries(tries: number): this
job.withTimeout(timeout: number): this
job.withBackoff(backoff: BackoffOptions): this
job.withMiddleware(...middleware: JobMiddleware[]): this
job.withTags(...tags: string[]): this

// Job control (inside handle())
await job.fail(exception?: Error | string): Promise<void>
await job.release(delay?: number): Promise<void>
await job.delete(): Promise<void>
```

---

## Dispatch Functions & Bus.batch()

Standalone dispatch helpers (zero `eval`/`Function` serialization).

```typescript
import {
  batch,
  Bus,
  chain,
  dispatch,
  dispatchAfter,
  dispatchChain,
  dispatchFunction,
  dispatchHandler,
  dispatchIf,
  dispatchSync,
  dispatchUnless,
  registerHandler,
} from '@stacksjs/bun-queue'

await dispatch(job, ...args)
await dispatchSync(job, ...args)
await dispatchIf(condition, job, ...args)
await dispatchUnless(condition, job, ...args)
await dispatchAfter(delayMs, job, ...args)
await dispatchChain([job1, job2, job3]) // one after the other, in any queues

// Safe cross-process named handler dispatch
registerHandler('send-digest', async (userId: string) => { /* ... */ })
await dispatchHandler('send-digest', ['user-1'], { queue: 'emails', attempts: 3 })

// In-process ephemeral function dispatch (args passed as array)
await dispatchFunction(async (a: number, b: number) => a + b, [2, 3], { queue: 'math' })
```

### chain()

```typescript
const queuedJob = await chain(job)
  .onQueue('emails')
  .onConnection('redis')
  .delay(5000)
  .withTries(3)
  .withTimeout(30000)
  .withBackoff([1000, 2000])
  .withTags('urgent', 'email')
  .dispatch()
```

### batch() / Bus.batch()

```typescript
// From the jobs, a name or the options of the batch
const jobBatch = await Bus.batch([job1, job2])
  .name('my-batch')
  .allowFailures()
  .withConcurrency(5)
  .onQueue('tasks')
  .onSuccess(async (b) => { console.log('All succeeded:', b.id) })
  .onFailure(async (b, err) => { console.error('Batch failed:', b.id, err) })
  .onFinally(async (b) => { console.log('Finished:', b.progress()) })
  .dispatch()

// Or via the batch() helper:
const jobBatch2 = await batch('my-batch')
  .add(job1)
  .addMany([job2, job3])
  .allowFailures()
  .withConcurrency(5)
  .onQueue('tasks')
  .dispatch()
```

The jobs may run in any process. The callbacks run in the process that dispatched the batch, right after a job finished there and within about a second when it finished elsewhere. They are functions and can't be stored, so they are gone if that process ends; from anywhere else, look the batch up:

```typescript
const found = await Bus.findBatch(jobBatch.id, 'tasks') // the batch's queue, 'default' if not set
found?.progress() // percent
found?.finished()
await found?.getJobs()
await Bus.cancelBatch(jobBatch.id, 'tasks')

await listBusBatches(queue) // all batches of a queue, newest first
```

A batch without `allowFailures()` is cancelled at the first failure, and one with `allowFailures(n)` at failure n + 1. Jobs that were removed count as failed. A `uniqueId()` only applies within the batch: two jobs with the same one are added once.

---

## BatchProcessor

Process groups of jobs together with chunking, progress tracking, and cooperative cancellation.

```typescript
import { BatchProcessor } from '@stacksjs/bun-queue'

const batchProc = new BatchProcessor(queue)
```

### Methods

```typescript
await batchProc.createBatch(jobs: T[], options?: BatchOptions): Promise<Batch<T>>
await batchProc.processBatch(
  batchId: string,
  handler: (jobs: Job<T>[], signal?: AbortSignal) => Promise<R[]>,
): Promise<R[]>
await batchProc.cancelBatch(batchId: string, reason?: string): Promise<boolean>
await batchProc.getBatch(batchId: string): Promise<Batch<T> | null>
await batchProc.getBatchJobs(batchId: string): Promise<Job<T>[]>
await batchProc.setBatchProgress(batchId: string, progress: number): Promise<void>
await batchProc.removeBatch(batchId: string): Promise<void>
```

`BatchOptions` are the options of a job, plus `batchSize`, the number of jobs that the handler gets at once (default: all), and `processTimeout` for the whole batch in ms. With `attempts` and `backoff`, a chunk whose handler fails is tried again; by default it is not. When it fails for good, so do the jobs after it, which are dead-lettered if `deadLetter` is on. The chunks before it stay completed.

If the process dies while it processes a batch, call `processBatch()` again after the `stalledThreshold` of the queue. It goes on with the jobs that are not done.

---

## PriorityQueue

Queue with multiple priority levels and optional dynamic aging/reordering.

```typescript
import { PriorityQueue } from '@stacksjs/bun-queue'

const pq = new PriorityQueue('urgent-tasks', {
  levels: 5,              // 0-4 priority levels
  defaultLevel: 2,        // default priority
})
```

### Methods

```typescript
await pq.add(data: T, options?: JobOptions): Promise<Job<T>>
pq.process(concurrency: number, handler: (job: Job<T>, signal?: AbortSignal) => Promise<any>): void
await pq.getJob(jobId: string): Promise<Job<T> | null>
await pq.getJobs(status: JobStatus, start?: number, end?: number): Promise<Job<T>[]>
await pq.getJobCounts(): Promise<Record<JobStatus, number>>
await pq.removeJob(jobId: string): Promise<void>
await pq.empty(): Promise<void>
await pq.close(): Promise<void>
```

---

## DeadLetterQueue

Stores permanently failed jobs with optional TTL retention and atomic `maxSize` capping.

```typescript
const dlq = queue.getDeadLetterQueue()
```

### Properties & Methods

```typescript
dlq.name // e.g. 'orders-dead-letter'
await dlq.count(): Promise<number>
await dlq.moveToDeadLetter(job: Job<T>, reason: string): Promise<void>
await dlq.getJob(jobId: string): Promise<Job<T> | null>
await dlq.getJobs(start?: number, end?: number): Promise<Job<T>[]>
await dlq.republishJob(jobId: string, options?: RepublishOptions): Promise<Job<T> | null>
await dlq.republishAll(options?: RepublishOptions & { limit?: number }): Promise<{ republished: number, failed: number }>
await dlq.pruneExpired(): Promise<number>
await dlq.pruneOlderThan(maxAgeMs: number): Promise<number>
await dlq.removeJob(jobId: string): Promise<boolean>
await dlq.clear(): Promise<void>
```

---

## CronScheduler

Timezone- and DST-aware recurring scheduler with persistent schedule metadata, and one run per occurrence however many processes use the queue.

```typescript
const scheduler = queue.getCronScheduler()

const id = await scheduler.schedule({
  cronExpression: '0 9 * * MON-FRI',
  timezone: 'America/New_York',
  data: { task: 'daily-digest' },
})

await scheduler.pauseSchedule(id)
await scheduler.resumeSchedule(id)
await scheduler.triggerNow(id) // immediately enqueue one run
const schedule = await scheduler.getSchedule(id) // null if there is none
const schedules = await scheduler.listSchedules()
await scheduler.unschedule(id)
```

---

## DistributedLock

Redis-based distributed locking with monotonic fencing tokens.

```typescript
import { DistributedLock } from '@stacksjs/bun-queue'

const queueLock = queue.getLock()
// or
const lock = new DistributedLock(redisClient, 'myapp:lock')
```

### Methods

```typescript
await lock.acquire(resource: string, options?: LockOptions): Promise<string | null>
await lock.acquireWithFence(resource: string, options?: LockOptions): Promise<FencedLockResult | null>
await lock.release(resource: string, token: string): Promise<boolean>
await lock.isLocked(resource: string): Promise<boolean>
await lock.extend(resource: string, token: string, duration: number): Promise<boolean>
await lock.withLock(resource: string, fn: (signal: AbortSignal) => Promise<T>, options?: LockOptions): Promise<T>
```

### LockOptions

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `duration` | `number` | `30000` | Lock duration (ms) |
| `autoExtend` | `boolean` | `true` | Extend the lock for as long as it is held |
| `extendInterval` | `number` | `duration / 3` | How often to extend it (ms) |
| `retries` | `number` | `0` | How often to try again if someone else holds the lock |
| `retryDelay` | `number` | `100` | Time between tries (ms), plus some jitter |
| `onLockLost` | `(resource, token) => void` | | Called when the lock turns out to be lost |

The signal that `withLock()` passes on is aborted with a `LockLostError` when the lock is lost.

---

## QueueGroup

Group related queues together.

```typescript
import { QueueGroup } from '@stacksjs/bun-queue'

const group = new QueueGroup('myapp', redisClient)
```

### Methods

```typescript
await group.addQueue(queue: Queue<T>, options: { name: string, limit?: number, maxConcurrency?: number }): Promise<void>
await group.removeQueue(queueName: string, groupName?: string): Promise<void>
await group.getAllGroups(): Promise<Group[]>
await group.getGroup(groupName: string): Promise<Group | null>
await group.processGroup(groupName: string, handler: (job: Job<T>, queueName: string) => Promise<R>): Promise<void>
await group.addJobToGroup(groupName: string, data: T): Promise<Job<T>[]>
await group.closeGroup(groupName: string): Promise<void>
await group.closeAll(): Promise<void>
```

`addJobToGroup()` adds the job to every queue of the group, and throws once more than `limit` (default: 1000) jobs are pending. `processGroup()` takes jobs from the queues in turns, at most `maxConcurrency` (default: 5) at the same time in each process that calls it.

---

## QueueObservable

Monitor queues in real time. Supports `Symbol.asyncDispose`.

```typescript
import { QueueObservable } from '@stacksjs/bun-queue'

const observable = new QueueObservable('myapp', redisClient)
```

### Methods

```typescript
observable.registerQueues(queues: Queue[]): void
await observable.createObservable(queues: Queue[], options?: ObservableOptions): Promise<Observable>
await observable.startObservable(observableId: string): Promise<void>
await observable.stopObservable(observableId: string): Promise<void>
await observable.removeObservable(observableId: string): Promise<void>
await observable.getAllObservables(): Promise<Observable[]>
await observable.getObservable(observableId: string): Promise<Observable | null>
await observable.getObservableStats(observableId: string): Promise<ObservableStats | null>
await observable.closeAll(): Promise<void>
```

---

## RateLimiter

Limit any action with an atomic sliding window. To limit how fast a queue runs its jobs, set the `limiter` option of the queue instead, see [Rate Limiting](/guide/rate-limiting).

```typescript
import { RateLimiter } from '@stacksjs/bun-queue'

const limiter = new RateLimiter(queue, {
  max: 100,
  duration: 60000,
  keyPrefix: (data) => `user:${data.userId}`,
})
```

### Methods

```typescript
await limiter.check(data?: any): Promise<RateLimitResult>
await limiter.checkByKey(key: string): Promise<RateLimitResult>

// The same without using up a request
await limiter.peek(data?: any): Promise<RateLimitResult>
await limiter.peekByKey(key: string): Promise<RateLimitResult>

// RateLimitResult: { limited: boolean, remaining: number, resetIn: number }
// Note: queue.isRateLimited() performs a read-only peek returning { limited: boolean, resetIn: number }
```

---

## Metrics

Collect throughput, error rates, and latency quantiles (`p50`/`p95`/`p99`), export Prometheus text format, and persist snapshots to Redis.

```typescript
const metrics = queue.getMetricsCollector() // null with `metrics: { enabled: false }`
const snapshot = await metrics?.getMetrics()
const promText = await metrics?.toPrometheus() // Prometheus exposition format
await metrics?.persistToRedis()
await metrics?.loadFromRedis()
```

These numbers are those of the process. How many jobs finished in all processes is recorded by default, per minute for a day and per hour for a month:

```typescript
const HOUR = 3_600_000
const today = await queue.getMetricsHistory({ range: 24 * HOUR, interval: HOUR })
// [{ time, completed, failed, avgDuration }, ...]
```

`range` has to be a multiple of `interval`, and `interval` a whole number of minutes or, beyond a day, hours. Set `metrics: { persistToRedis: false }` to record nothing.

---

## QueueManager

Manage multiple queue connections. Supports `await using` (`Symbol.asyncDispose`).

```typescript
import { closeQueueManager, getQueueManager } from '@stacksjs/bun-queue'

const manager = getQueueManager({
  default: 'redis',
  connections: {
    redis: {
      driver: 'redis',
      redis: { url: 'redis://localhost:6379' },
    },
  },
})
```

### Methods

```typescript
manager.connection(name?: string): QueueConnection
manager.queue(name?: string, connection?: string): Queue
manager.getConnections(): string[]
await manager.addConnection(name: string, config: QueueConnectionConfig): Promise<void>
await manager.removeConnection(name: string): Promise<void>
manager.setDefaultConnection(name: string): void
manager.getDefaultConnection(): string
await manager.closeAll(): Promise<void>

// Global helpers
const manager = getQueueManager(config?)
setQueueManager(manager)
await closeQueueManager()
```

---

## Middleware

Built-in composable middleware for `JobBase` and `QueueWorker`. **All middleware duration parameters are in seconds.**

```typescript
import { middleware } from '@stacksjs/bun-queue'

class MyJob extends JobBase {
  middleware = [
    middleware.rateLimit(10, 60),                       // 10 per 60 seconds
    middleware.unique('invoice', 60),                   // unique for 60 seconds
    middleware.throttle(5, 10),                         // 5 per 10 seconds
    middleware.withoutOverlapping('sync', 30),          // 30-second overlap lock
    middleware.circuitBreaker('billing-api', 5, 30),    // trip after 5 failures, 30s cooldown
    middleware.throttlesExceptions(5, 60),              // 5 exceptions per 60 seconds
    middleware.skipIf(() => isMaintenanceMode),         // conditional skip
    middleware.skipIfBatchCancelled(),                  // skip if parent batch was cancelled
    middleware.logging(),                               // structured start/completed/failed logs
    middleware.onFailure((job, error) => notify(error)), // failure hook (job, error)
  ]

  async handle() { /* ... */ }
}
```

A job gets the middleware of its class, from a field like this one, a `static middleware()` method or `withMiddleware()` on the single job. In a queue, middleware is stored as its class and settings, so it reaches the worker in all of these cases. Two kinds can't be stored and have to come from the class, which the worker has too; dispatching throws if they don't:

- middleware with functions in it, such as `skipIf` or a key that is a function
- your own classes, unless you register them in every process. Their fields must be plain data

```typescript
class ForTenant implements JobMiddleware {
  constructor(private readonly tenant: string) {}
  async handle(job, next) { /* ... */ return next() }
}
registerMiddleware(ForTenant)

await new MyJob().withMiddleware(new ForTenant('acme')).dispatch()
```

`rateLimit`, `throttle`, `throttlesExceptions` and `withoutOverlapping` put a job that has to wait back in the queue without using up an attempt: until the window ends, or for one second when another job is running. `releaseAfter(seconds)` changes that, `backoff(seconds)` for `throttlesExceptions`. With `dontRelease()`, `rateLimit`, `throttle` and `withoutOverlapping` let the attempt fail instead.

### Available Middleware

| Middleware | Factory | Description |
|-----------|---------|-------------|
| `RateLimitMiddleware` | `middleware.rateLimit(keyOrMax, maxOrDecay, decaySeconds?)` | Limit job rate (window in seconds) |
| `UniqueJobMiddleware` | `middleware.unique(keyPrefixOrTtl?, ttlSeconds?)` | Prevent duplicate jobs (TTL in seconds) |
| `ThrottleMiddleware` | `middleware.throttle(max, everySeconds?, keyPrefix?)` | Throttle execution (interval in seconds) |
| `WithoutOverlappingMiddleware` | `middleware.withoutOverlapping(keyOrExpire?, expireAfterSeconds?)` | Prevent concurrent execution (lock TTL in seconds) |
| `CircuitBreakerMiddleware` | `middleware.circuitBreaker(keyName, failureThreshold?, cooldownSeconds?, windowSeconds?)` | Open/half-open circuit breaker |
| `ThrottlesExceptionsMiddleware` | `middleware.throttlesExceptions(maxAttempts?, decaySeconds?)` | Pause jobs after repeated exceptions (window in seconds) |
| `SkipIfMiddleware` | `middleware.skipIf(condition)` | Conditionally skip execution |
| `SkipIfBatchCancelledMiddleware` | `middleware.skipIfBatchCancelled()` | Skip when parent batch is cancelled |
| `LoggingMiddleware` | `middleware.logging(onLog?)` | Structured lifecycle logging |
| `FailureMiddleware` | `middleware.onFailure((job, error) => ...)` | Custom failure handling hook |

---

## LeaderElection

Elect a leader among distributed instances with monotonic fencing terms. Supports `Symbol.asyncDispose`.

```typescript
import { LeaderElection } from '@stacksjs/bun-queue'

const election = new LeaderElection(redisClient, {
  heartbeatInterval: 10000,
  leaderTimeout: 30000,
  onBecomeLeader: () => console.log('I am the leader'),
  onLeadershipLost: () => console.log('Lost leadership'),
  onLeaderChanged: (id) => console.log('New leader:', id),
})

await election.start()
election.isCurrentLeader()
election.getCurrentTerm()
await election.getCurrentLeader()
await election.stop()
```

---

## WorkCoordinator

Distribute work across instances.

```typescript
import { WorkCoordinator } from '@stacksjs/bun-queue'

const coordinator = new WorkCoordinator(redisClient, {
  pollInterval: 5000,
  maxWorkersPerInstance: 10,
  jobsPerWorker: 10,
})

await coordinator.start()
coordinator.getWorkerCount()
await coordinator.getInstanceStatistics()
await coordinator.stop()
```

---

## JobEvents

Event emitter for queue lifecycle events (accessed via `queue.events`). It reports what this process does; see [RemoteQueueEvents](#remotequeueevents) for the others.

```typescript
queue.events.on('jobAdded', (jobId, name) => {})
queue.events.on('jobRemoved', (jobId) => {})
queue.events.on('jobCompleted', (jobId, result) => {})
queue.events.on('jobFailed', (jobId, error) => {})
queue.events.on('jobProgress', (jobId, progress) => {})
queue.events.on('jobActive', (jobId) => {})
queue.events.on('jobStalled', (jobId) => {})
queue.events.on('jobDelayed', (jobId, delay) => {})
queue.events.on('jobRetried', (jobId, attemptsMade) => {})
queue.events.on('cronScheduled', (jobId, nextRunAt) => {})
queue.events.on('ready', () => {})
queue.events.on('error', (error) => {})

// Queue events
queue.events.on('queuePaused', (queueName) => {})
queue.events.on('queueResumed', (queueName) => {})
queue.events.on('queueDrained', (queueName) => {})
queue.events.on('queueObliterated', (queueName) => {})
queue.events.on('queueClosed', (queueName) => {})

// Leader election, with horizontal scaling
queue.events.on('leaderElected', (instanceId, term) => {})
queue.events.on('leadershipLost', (instanceId) => {})

// Batch events
queue.events.on('batchAdded', (batchId, jobIds) => {})
queue.events.on('batchCompleted', (batchId, results) => {})
queue.events.on('batchFailed', (batchId, errors) => {})
queue.events.on('batchProgress', (batchId, progress) => {})

// Group events
queue.events.on('groupCreated', (groupName) => {})
queue.events.on('groupRemoved', (groupName) => {})

// Observable events
queue.events.on('observableStarted', (observableId) => {})
queue.events.on('observableStopped', (observableId) => {})

// Dead letter events
queue.events.on('jobMovedToDeadLetter', (jobId, dlqName, reason) => {})
queue.events.on('jobRepublishedFromDeadLetter', (jobId, originalQueue) => {})
```

---

## RemoteQueueEvents

The events of a queue from every process that uses it, through Redis pub/sub. Not available with the `memory` and `database` drivers.

```typescript
import { RemoteQueueEvents } from '@stacksjs/bun-queue'

using events = new RemoteQueueEvents('emails', { redis: { url: 'redis://localhost:6379' }, prefix: 'myapp' })
await events.ready

events.on('jobCompleted', jobId => console.log('Completed:', jobId))
```

Results are not sent along: read them with `queue.getJob(jobId)`. Events that happen while the connection is down are lost, so don't use them for work that has to be done. Events about a process itself, such as `ready`, `error` and `queueClosed`, stay there. A queue with `publishEvents: false` sends none.

---

## Errors

| Error | Meaning |
|-------|---------|
| `QueueFullError` | `add()` was refused because the queue has `maxQueueSize` jobs |
| `JobTimeoutError` | The job ran longer than its `timeout` |
| `JobExpiredError` | The job was not started before its `ttl` or `expiresAt` |
| `JobCancelledError` | The job was cancelled with `cancelJob()` |
| `JobDependencyError` | A job in `dependsOn` failed, with `onDependencyFail: 'fail'` |
| `UnprocessableJobError` | No job class or handler is registered for the job |
| `JobLeaseLostError` | The job was taken back or removed while it ran, so its result is dropped |
| `WorkerShutdownError` | The worker stopped before the job finished. The job goes back without using an attempt |
| `LockContentionError` | Another worker holds the lock of the job. It goes back without using an attempt |
| `LockLostError` | Reason of the signal of `withLock()` when the lock is lost |

Expired, cancelled and unprocessable jobs and those with a failed dependency are not tried again. They go to the dead letter queue if it is enabled.

---

## Types

### JobStatus

```typescript
type JobStatus = 'waiting' | 'active' | 'completed' | 'failed' | 'delayed' | 'paused' | 'blocked'
```

### JobState

```typescript
type JobState = JobStatus | 'unknown'
```

### LogLevel

```typescript
type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent'
```
