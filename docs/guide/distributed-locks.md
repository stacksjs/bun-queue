# Distributed Locks

Learn how jobs are kept from running twice at the same time, and how to protect the things that several jobs share.

## One Worker per Job

A job is only handed to one worker at a time, however many workers and servers there are. This needs no option: workers take jobs from the queue in one atomic step, and hold a lease on each while they run it.

### Long jobs and heartbeats

A job counts as stalled when its worker has not heartbeated it within
`stalledThreshold` (default 30 seconds). The worker heartbeats every job it
runs at a third of that for as long as the handler is alive, so a job that runs
for an hour on a live worker is never handed to a second one, and a job whose
worker died is back in the queue within one threshold of its last heartbeat.

A job can set its own threshold with the `lease` option, in milliseconds:

```typescript
await queue.add({ videoId }, { lease: 120_000 })
```

The heartbeat runs on a timer, so a handler that blocks the event loop for
longer than its lease (a long synchronous loop or native call) should call
`job.heartbeat()` between phases. It returns `false` once the job is no longer
active, so the handler can stop early.

### Stalled jobs

```typescript
const queue = new Queue('critical-ops', {
  stalledJobCheckInterval: 10000,   // Check every 10 seconds
  maxStalledJobRetries: 3           // Fail a job that stalled more often than this
})

queue.events.on('jobStalled', (jobId) => {
  console.log(`Job ${jobId} has stalled`)
})
```

### Jobs that must not run again

A job can run more than once: it is retried after an error, and after its worker died halfway. For work that must not be repeated, turn both off and make the work itself safe to repeat where you can:

```typescript
const payments = new Queue('payments', {
  defaultJobOptions: { attempts: 1 },
  maxStalledJobRetries: 0
})

payments.process(5, async (job) => {
  const { paymentId, amount, userId } = job.data

  // The provider ignores a second charge with the same key
  await charge(userId, amount, { idempotencyKey: paymentId })
})
```

## Locks for Shared Resources

Different jobs may work on the same thing at once. Use a lock to have them take turns:

```typescript
const inventory = new Queue('inventory')
const lock = inventory.getLock()!

inventory.process(5, async (job) => {
  const { productId, quantity } = job.data

  // Jobs for the same product take turns, others run side by side
  await lock.withLock(`product:${productId}`, async (signal) => {
    const stock = await getStock(productId)
    signal.throwIfAborted()
    await setStock(productId, stock - quantity)
  }, { duration: 10_000, retries: 50, retryDelay: 100 })
})
```

`withLock()` throws if it can't get the lock within its `retries`, which fails the job and has it retried later.

The lock is extended for as long as the function runs, and runs out by itself if the process dies. If it is lost while the function still runs, for example because Redis could not be reached for longer than `duration`, `signal` is aborted.

Locks belong to their queue. For one that several queues share, create it yourself:

```typescript
import { DistributedLock } from '@stacksjs/bun-queue'

const lock = new DistributedLock(redisClient, 'myapp:lock')
```

### Fencing tokens

A process that stops for a while, say for garbage collection, can lose its lock without noticing and then write anyway. A fencing token closes that gap: each holder gets a higher number than the one before, and the storage refuses writes with a lower number than it has seen.

```typescript
const held = await lock.acquireWithFence('report')
if (held) {
  try {
    await db.query(
      'UPDATE reports SET body = $1, fence = $2 WHERE id = $3 AND fence < $2',
      [body, held.fencingToken, id]
    )
  }
  finally {
    await lock.release('report', held.token)
  }
}
```

The tokens are of the size of a timestamp in milliseconds, so store them in a 64-bit column.

## Leader Election

With `horizontalScaling`, the instances of a queue elect a leader, which does the work that only one of them should do, such as the check for stalled jobs and the cleanup:

```typescript
const queue = new Queue('tasks', {
  horizontalScaling: {
    enabled: true,
    maxWorkersPerInstance: 4,
    jobsPerWorker: 10,
    leaderElection: {
      heartbeatInterval: 5000,      // Leader heartbeat every 5s
      leaderTimeout: 15000          // Leader considered dead after 15s
    }
  }
})

queue.events.on('leaderElected', (instanceId) => {
  console.log(`This instance, ${instanceId}, is now the leader`)
})

queue.events.on('leadershipLost', () => {
  console.log('This instance is no longer the leader')
})
```

Every instance has a random id. If you set `instanceId` yourself, make sure that no two instances have the same one, or both will take themselves for the leader.

To run something on a schedule once across all instances, use a [cron job](./cron.md): it needs no leader.

## Next Steps

- Set up [cron jobs](./cron.md)
- Configure [dead letter queues](./dead-letter-queue.md)
- Learn about [rate limiting](./rate-limiting.md)
