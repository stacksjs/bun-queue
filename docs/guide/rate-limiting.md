# Rate Limiting

Learn how to control the rate at which jobs are processed to prevent overwhelming external services or resources.

## Overview

Rate limiting allows you to control how many jobs are processed within a given time window. This is essential when working with external APIs that have rate limits or when you need to protect your own resources.

## Limit a Queue

Set a `limiter` on the queue that processes the jobs:

```typescript
import { Queue } from '@stacksjs/bun-queue'

const queue = new Queue('api-calls', {
  limiter: {
    max: 100, // at most 100 jobs start
    duration: 60_000, // in any 60 seconds
  },
})
```

Add as many jobs as you like. No more than `max` of them start within any `duration`, across all workers of the queue. The others stay in line and keep their order, so a job with a higher priority still goes first. A retry counts as another start.

The limit applies where jobs are processed: give every process that works on the queue the same `limiter`.

## Rate Limiter Options

```typescript
interface RateLimiter {
  max: number                  // Maximum number of jobs
  duration: number             // Time window in milliseconds
  keyPrefix?: string | ((data: any) => string)  // Per-key rate limiting
}
```

## Is the Queue Limited Right Now?

```typescript
const { limited, resetIn } = await queue.isRateLimited()
if (limited) console.log(`The next job starts in ${resetIn}ms`)
```

This only looks, it doesn't use up a start. With a `keyPrefix`, pass the key (`queue.isRateLimited('user-1')`) or the data of a job (`queue.isRateLimited(undefined, { userId: 'user-1' })`).

## Limiting Something Else

A `RateLimiter` of your own counts whatever you want to limit, apart from the starts of jobs. For example, to turn away requests instead of queueing them:

```typescript
import { RateLimiter } from '@stacksjs/bun-queue'

const limiter = new RateLimiter(queue, { max: 100, duration: 60_000 })
const { limited, remaining, resetIn } = await limiter.check()

if (!limited) {
  await queue.add({ url: 'https://api.example.com/endpoint' })
  console.log(`Job added. ${remaining} requests remaining.`)
} else {
  console.log(`Rate limited. Try again in ${resetIn}ms.`)
}
```

## Rate Limit Result

The `check()` method returns:

```typescript
interface RateLimitResult {
  limited: boolean    // Whether the rate limit has been exceeded
  remaining: number   // Number of jobs remaining in the window
  resetIn: number     // Milliseconds until the window resets
}
```

## Per-Key Rate Limiting

Rate limit based on specific keys (e.g., per user or per API endpoint):

```typescript
const queue = new Queue('api-calls', {
  limiter: {
    max: 10,
    duration: 60000,
    keyPrefix: 'userId' // Use userId from job data as the key
  }
})

// At most 10 jobs per minute start for each user
await queue.add({ userId: 'user-1', action: 'fetch' })
await queue.add({ userId: 'user-2', action: 'fetch' })
```

Jobs over the limit of their key are delayed until it has room, so they don't hold up the jobs of other keys.

### Dynamic Key Generation

Use a function to generate rate limit keys:

```typescript
const queue = new Queue('api-calls', {
  limiter: {
    max: 100,
    duration: 60000,
    keyPrefix: (data) => `${data.tenantId}:${data.endpoint}`
  }
})

// Rate limit per tenant per endpoint
await queue.add({
  tenantId: 'tenant-1',
  endpoint: '/users',
  method: 'GET'
})
```

## Check by Key

Check rate limits for a specific key:

```typescript
const limiter = new RateLimiter(queue, {
  max: 10,
  duration: 60000
})

// Check rate limit for a specific user
const result = await limiter.checkByKey('user-123')

if (!result.limited) {
  // Proceed with operation
}
```

## Examples

### Calling an API with a Limit

```typescript
const apiQueue = new Queue('external-api', {
  limiter: {
    max: 1000,
    duration: 3_600_000, // 1000 requests per hour
  },
})

apiQueue.process(10, job => fetch(`https://api.example.com${job.data.endpoint}`))

await apiQueue.add({ endpoint: '/users' })
```

### Refusing More Emails per User

```typescript
const emailQueue = new Queue('emails')
const perUser = new RateLimiter(emailQueue, { max: 5, duration: 3_600_000 })

async function sendEmail(recipientId: string, subject: string, body: string) {
  const { limited } = await perUser.checkByKey(recipientId)
  if (limited) return false

  await emailQueue.add({ recipientId, subject, body })
  return true
}
```

### Multi-Tenant Rate Limiting

```typescript
const requestQueue = new Queue('requests', {
  limiter: {
    max: 1000,
    duration: 60000,
    keyPrefix: (data) => data.tenantId
  }
})

// Each tenant gets 1000 requests per minute
await requestQueue.add({
  tenantId: 'acme-corp',
  action: 'process'
})
```

## Best Practices

1. **Set Appropriate Limits**: Match your rate limits to external API limits with some buffer
2. **Use Per-Key Limiting**: For multi-user systems, rate limit per user or tenant
3. **Watch the Backlog**: Jobs that arrive faster than the limit allows keep piling up

## Next Steps

- Configure [distributed locks](./distributed-locks.md)
- Set up [cron jobs](./cron.md)
- Learn about [dead letter queues](./dead-letter-queue.md)
