---
title: Usage
description: Learn how to use bun-queue to create, process, and manage jobs.
---

# Usage

## Basic Queue

```typescript
import { Queue } from '@stacksjs/bun-queue'

const emailQueue = new Queue('emails')

await emailQueue.add({ to: 'user@example.com', subject: 'Welcome!' })

emailQueue.process(5, async (job) => {
  console.log('Sending email to:', job.data.to)
  return { sent: true }
})
```

## Dispatching Class-Based Jobs

```typescript
import { batch, chain, dispatch, dispatchAfter, dispatchIf } from '@stacksjs/bun-queue'

// Basic dispatch
await dispatch(new SendEmailJob('user@example.com'))

// Conditional
await dispatchIf(user.isVerified, new SendEmailJob(user.email))

// Delayed
await dispatchAfter(5000, new SendEmailJob(user.email))

// Fluent chain
await chain(new SendEmailJob(user.email))
  .onQueue('emails')
  .withTries(5)
  .delay(1000)
  .dispatch()

// Batch
const result = await batch('welcome-batch')
  .add(new SendEmailJob('a@example.com'))
  .add(new SendEmailJob('b@example.com'))
  .allowFailures()
  .dispatch()
```

## Rate Limiting

```typescript
const queue = new Queue('api-calls', {
  limiter: {
    max: 100,
    duration: 60000, // 100 requests per minute
  },
})

// Per-key rate limiting
const perUser = new Queue('user-api-calls', {
  limiter: {
    max: 10,
    duration: 1000,
    keyPrefix: (data) => `user:${data.userId}`,
  },
})

// Manual read-only check (does not consume tokens)
const { limited, resetIn } = await queue.isRateLimited()
```

## Distributed Locks

```typescript
const queue = new Queue('tasks')
const lock = queue.getLock()!

// Manual lock usage
const token = await lock.acquire('my-resource', { duration: 5000 })
if (token) {
  try {
    // ... critical section ...
  } finally {
    await lock.release('my-resource', token)
  }
}

// Or use the helper
await lock.withLock('my-resource', async (signal) => {
  // ... automatically locked and released; `signal` is aborted if the lock is lost ...
})
```

## Queue Manager

Manage multiple queues and connections:

```typescript
import { getQueueManager } from '@stacksjs/bun-queue'

const manager = getQueueManager({
  default: 'redis',
  connections: {
    redis: {
      driver: 'redis',
      redis: { url: 'redis://localhost:6379' },
    },
  },
})

const emailQueue = manager.queue('emails')
const taskQueue = manager.queue('tasks')

// Cleanup
await manager.closeAll()
```

## Next Steps

- [Configuration](/configuration) — Full configuration reference
- [Priority Queues](/guide/priority) — Process jobs by importance
- [Cron Jobs](/guide/cron) — Schedule recurring jobs
- [Dead Letter Queues](/guide/dead-letter-queue) — Handle permanently failed jobs
- [Failed Jobs](/guide/failed) — Retry strategies and error handling
