---
title: Failed Job Handling
description: Handle failed jobs, retries, and dead letter queues in bun-queue
---

# Failed Job Handling

When a job processor throws an error, `bun-queue` records the error and either schedules a retry (if attempts remain) or moves the job to the failed state:

```typescript
import { Queue } from '@stacksjs/bun-queue'

const queue = new Queue('tasks')

queue.process(5, async (job) => {
  // If this throws, job is marked as failed
  return await riskyOperation(job.data)
})
```

## Retry Configuration

### Basic Retries

```typescript
// Retry up to 3 times with no delay
await queue.add(
  { task: 'send-email' },
  {
    attempts: 3,
  }
)
```

### Fixed Backoff

Retry with a constant delay between attempts:

```typescript
await queue.add(
  { task: 'api-call' },
  {
    attempts: 5,
    backoff: {
      type: 'fixed',
      delay: 5000, // Wait 5 seconds between each retry
    },
  }
)
// Retry times: 5s, 5s, 5s, 5s
```

### Exponential Backoff

Retry with increasing delays:

```typescript
await queue.add(
  { task: 'api-call' },
  {
    attempts: 5,
    backoff: {
      type: 'exponential',
      delay: 1000, // Base delay of 1 second
    },
  }
)
// Retry times: 1s, 2s, 4s, 8s (exponential growth)
```

### Default Retry Configuration

Set defaults for all jobs in a queue:

```typescript
const queue = new Queue('tasks', {
  defaultJobOptions: {
    attempts: 3,
    backoff: {
      type: 'exponential',
      delay: 1000,
    },
  },
})
```

## Monitoring Failed Jobs

### Get Failed Jobs

```typescript
// Get all failed jobs
const failedJobs = await queue.getJobs('failed')

for (const job of failedJobs) {
  console.log('Failed job:', job.id)
  console.log('Data:', job.data)
  console.log('Reason:', job.failedReason)
  console.log('Attempts:', job.attemptsMade)
  console.log('Stacktrace:', job.stacktrace)
}
```

### Get Job Counts

```typescript
const counts = await queue.getJobCounts()
console.log('Failed jobs:', counts.failed)
console.log('Waiting jobs:', counts.waiting)
console.log('Active jobs:', counts.active)
```

### Listen to Failure Events

```typescript
queue.events.on('jobFailed', (jobId, error) => {
  console.error(`Job ${jobId} failed:`, error.message)

  // Alert, log, or take action
  alerting.notify({
    title: 'Job Failed',
    message: error.message,
    jobId,
  })
})
```

## Retrying Failed Jobs

### Manual Retry

```typescript
// Get a specific failed job
const job = await queue.getJob('failed-job-id')

if (job) {
  // Retry the job (puts it back in waiting queue)
  await job.retry()
  console.log(`Job ${job.id} queued for retry`)
}
```

### Retry All Failed Jobs

```typescript
async function retryAllFailed(queue: Queue) {
  const failedJobs = await queue.getJobs('failed')

  console.log(`Retrying ${failedJobs.length} failed jobs`)

  for (const job of failedJobs) {
    await job.retry()
  }
}
```

### Conditional Retry

```typescript
async function retryRecoverable(queue: Queue) {
  const failedJobs = await queue.getJobs('failed')

  for (const job of failedJobs) {
    // Only retry certain errors
    if (job.failedReason?.includes('timeout') ||
        job.failedReason?.includes('network')) {
      await job.retry()
      console.log(`Retrying job ${job.id} - recoverable error`)
    } else {
      console.log(`Skipping job ${job.id} - unrecoverable error`)
    }
  }
}
```

## Dead Letter Queue

For jobs that fail after all retry attempts, use a dead letter queue:

### Enable Dead Letter Queue

```typescript
const queue = new Queue('tasks', {
  defaultDeadLetterOptions: {
    enabled: true,
    maxRetries: 3,
    queueSuffix: '-dead-letter',
    removeFromOriginalQueue: true,
  },
})
```

### Per-Job Dead Letter Configuration

```typescript
await queue.add(
  { task: 'critical-operation' },
  {
    attempts: 5,
    deadLetter: {
      enabled: true,
      maxRetries: 5,
    },
  }
)
```

### Using DeadLetterQueue Directly

```typescript
import { Queue, DeadLetterQueue } from '@stacksjs/bun-queue'

const mainQueue = new Queue('tasks')
const dlq = new DeadLetterQueue(mainQueue, {
  queueSuffix: '-dlq',
  maxRetries: 3,
})

// Move a failed job to DLQ manually
await dlq.moveToDeadLetter(failedJob, 'Max retries exceeded')

// Get jobs from DLQ
const deadJobs = await dlq.getJobs()

// Republish from DLQ to original queue
for (const job of deadJobs) {
  await dlq.republishJob(job.id)
}
```

### Dead Letter Queue Events

```typescript
queue.events.on('jobMovedToDeadLetter', (jobId, dlqName, reason) => {
  console.log(`Job ${jobId} moved to ${dlqName}: ${reason}`)

  // Alert operations team
  alerting.critical({
    title: 'Job Permanently Failed',
    jobId,
    reason,
    queue: dlqName,
  })
})

queue.events.on('jobRepublishedFromDeadLetter', (jobId, originalQueue) => {
  console.log(`Job ${jobId} republished to ${originalQueue}`)
})
```

## Failed Jobs Management

### Remove Failed Jobs

```typescript
// Remove a specific failed job
const job = await queue.getJob('failed-job-id')
await job.remove()

// Remove all failed jobs
async function clearFailedJobs(queue: Queue) {
  const failedJobs = await queue.getJobs('failed')
  for (const job of failedJobs) {
    await job.remove()
  }
}
```

### Export Failed Jobs

```typescript
async function exportFailedJobs(queue: Queue) {
  const failedJobs = await queue.getJobs('failed')

  const exported = failedJobs.map(job => ({
    id: job.id,
    data: job.data,
    reason: job.failedReason,
    attempts: job.attemptsMade,
    stacktrace: job.stacktrace,
    timestamp: job.timestamp,
    finishedOn: job.finishedOn,
  }))

  await Bun.write(
    'failed-jobs.json',
    JSON.stringify(exported, null, 2)
  )

  return exported
}
```

### Cleanup Old Failed Jobs

```typescript
async function cleanupOldFailed(queue: Queue, olderThanMs: number) {
  const failedJobs = await queue.getJobs('failed')
  const cutoff = Date.now() - olderThanMs

  let removed = 0
  for (const job of failedJobs) {
    if (job.finishedOn && job.finishedOn < cutoff) {
      await job.remove()
      removed++
    }
  }

  console.log(`Removed ${removed} old failed jobs`)
}

// Remove failed jobs older than 7 days
await cleanupOldFailed(queue, 7 * 24 * 60 * 60 * 1000)
```

## Error Handling Patterns

### Categorize Errors

```typescript
queue.process(5, async (job) => {
  try {
    return await processJob(job.data)
  } catch (error) {
    // Categorize errors for different handling
    if (error.code === 'ECONNREFUSED') {
      // Transient error - will retry
      throw new Error(`Connection failed: ${error.message}`)
    }

    if (error.code === 'INVALID_DATA') {
      // Permanent error - no retry
      job.opts.attempts = 0 // Prevent further retries
      throw new Error(`Invalid data: ${error.message}`)
    }

    // Unknown error
    throw error
  }
})
```

### Records of Failed Jobs

A `QueueWorker` also records jobs that failed for good, with their payload and error, apart from the queue. The records are there even if the job was removed. Look through them and queue the jobs again with a `FailedJobManager`, or with `bun-queue failed` and `bun-queue retry`:

```typescript
import { FailedJobManager } from '@stacksjs/bun-queue'

const failed = new FailedJobManager('redis', { queueConfig: { prefix: 'myapp' } })

for (const job of await failed.all({ limit: 50 })) {
  console.log(job.queue, job.failed_at, job.exception)
}
await failed.retry(id)
await failed.retryAll()
await failed.prune(24 * 7) // remove records older than a week
```

Records are kept until you remove them, unless the `failed` option of the worker's configuration has limits:

```typescript
new QueueWorker({
  default: 'redis',
  connections: { redis: { driver: 'redis', prefix: 'myapp' } },
  failed: {
    maxAge: 30 * 24 * 60 * 60 * 1000, // 30 days
    maxCount: 10_000,
  },
})
```

In Redis, they are stored under `failed_jobs`, or `failed_jobs:<prefix>` for queues with a prefix of their own. Up to version 0.1.12, it was `failed_jobs` for all of them; set `failed.prefix` to keep using that. With SQLite, they are in the `failed_jobs` table (`failed.table`).

### Retry with Modified Data

```typescript
queue.events.on('jobFailed', async (jobId, error) => {
  const job = await queue.getJob(jobId)

  if (job && error.message.includes('rate limit')) {
    // Re-add with longer delay
    await queue.add(job.data, {
      ...job.opts,
      delay: 60000, // Wait 1 minute
      attempts: 3,
    })

    // Remove the failed job
    await job.remove()
  }
})
```

## Best Practices

### 1. Set Appropriate Retry Counts

```typescript
// API calls - might have rate limits
await queue.add(data, { attempts: 5, backoff: { type: 'exponential', delay: 1000 } })

// Email sending - usually works or fails permanently
await queue.add(data, { attempts: 3, backoff: { type: 'fixed', delay: 5000 } })

// Critical operations - needs manual review
await queue.add(data, { attempts: 1, deadLetter: true })
```

### 2. Log Failure Information

```typescript
queue.process(5, async (job) => {
  try {
    return await processJob(job.data)
  } catch (error) {
    console.error({
      event: 'job_failed',
      jobId: job.id,
      attempt: job.attemptsMade + 1,
      maxAttempts: job.opts.attempts,
      error: error.message,
      data: job.data,
    })
    throw error
  }
})
```

### 3. Monitor Failure Rates

```typescript
let successCount = 0
let failureCount = 0

queue.events.on('jobCompleted', () => successCount++)
queue.events.on('jobFailed', () => failureCount++)

setInterval(() => {
  const total = successCount + failureCount
  if (total > 0) {
    const failureRate = (failureCount / total) * 100
    console.log(`Failure rate: ${failureRate.toFixed(2)}%`)

    if (failureRate > 10) {
      alerting.warn(`High failure rate: ${failureRate}%`)
    }
  }

  // Reset counters
  successCount = 0
  failureCount = 0
}, 60000) // Every minute
```

## Next Steps

- Configure [Cron Jobs](/guide/cron)
- Learn about [Dead Letter Queues](/guide/dead-letter-queue)
- Explore [Rate Limiting](/guide/rate-limiting)
