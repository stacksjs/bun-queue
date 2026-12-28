---
title: Worker Configuration
description: Configure workers for processing jobs in bun-queue
---

# Worker Configuration

## Basic Processing

Process jobs directly on a queue with `queue.process(concurrency, handler)`:

```typescript
import { Queue } from '@stacksjs/bun-queue'

const queue = new Queue('tasks')

queue.process(5, async (job) => {
  // Your job logic here
  const result = await processTask(job.data)

  return result
})
```

### Using the Worker Class

For more control, use the `Worker` class directly:

```typescript
import { Queue, Worker } from '@stacksjs/bun-queue'

const queue = new Queue('tasks')

const worker = new Worker(queue, 5, async (job, signal) => {
  console.log(`Worker processing job ${job.id}`)
  if (signal?.aborted) throw new Error('Job aborted')
  return await processTask(job.data)
})
worker.start()
```

### How Idle Workers Find Jobs

With Redis, an idle worker is told about new jobs through pub/sub, whichever process adds them. It starts them at once and wakes up by itself when a delayed job is due or the rate limit allows the next one. It also looks for jobs once a second, in case a message was lost.

For this, all workers that share a Redis client open one more connection. If the Redis user may not subscribe to channels (`&*` in its ACL), workers look for jobs up to ten times a second instead. So they do with the memory and database drivers.

## Worker Configuration

### QueueWorker Configuration Options

```typescript
interface WorkerOptions {
  connection?: string
  queue?: string | string[]
  name?: string
  // Number of concurrent jobs to process
  concurrency?: number
  // Multi-queue scheduling strategy: 'priority' | 'round-robin' | 'weighted'
  queueStrategy?: 'priority' | 'round-robin' | 'weighted'
  // Stop after a job once the whole process uses this many MB (default: 0 = unlimited;
  // the CLI, whose process does nothing else, stops at 256)
  memory?: number
  // Per-job timeout in milliseconds (0 = no timeout)
  timeout?: number
  // Time in milliseconds between two looks for jobs when queues are empty. With Redis, workers
  // are told about new jobs, and only look for them this often if that is not possible
  sleep?: number
  // Attempts for jobs that set none, neither themselves nor in their queue's
  // defaultJobOptions (default: 3)
  maxTries?: number
  // Stop automatically once queues are empty
  stopWhenEmpty?: boolean
  // Stop after processing N jobs (0 = unlimited)
  maxJobs?: number
  // Stop after running N seconds (0 = unlimited)
  maxTime?: number
  // Rest delay between jobs in ms
  rest?: number
  // Worker-level middleware stack
  middleware?: JobMiddleware[]
  logLevel?: 'debug' | 'info' | 'warn' | 'error' | 'silent'
}
```

### Example Configuration

```typescript
// Configure stalled detection & retries on Queue, and concurrency on Worker
const queue = new Queue('tasks', {
  stalledJobCheckInterval: 30000,
  maxStalledJobRetries: 3,
})

const worker = new Worker(queue, 10, processor)
worker.start()
```

## Concurrency

### Setting Concurrency

```typescript
// Process 1 job at a time (serial)
queue.process(1, async (job) => { /* ... */ })

// Process up to 10 jobs concurrently
queue.process(10, async (job) => { /* ... */ })

// Dynamic concurrency based on system
const cores = navigator.hardwareConcurrency || 4
queue.process(cores, async (job) => { /* ... */ })
```

### Concurrency Strategies

**CPU-bound tasks** (image processing, compression):
```typescript
// Use number of CPU cores
const concurrency = navigator.hardwareConcurrency || 4
queue.process(concurrency, async (job) => {
  await processImage(job.data.imageUrl)
})
```

**I/O-bound tasks** (API calls, database operations):
```typescript
// Higher concurrency for I/O tasks
queue.process(50, async (job) => {
  await fetch(job.data.webhookUrl, {
    method: 'POST',
    body: JSON.stringify(job.data.payload),
  })
})
```

**Memory-intensive tasks**:
```typescript
// Lower concurrency to manage memory
queue.process(2, async (job) => {
  await processLargeFile(job.data.filePath)
})
```

## Job Processing

### Accessing Job Data

```typescript
queue.process(5, async (job) => {
  // Job properties
  console.log('Job ID:', job.id)
  console.log('Job name:', job.name)
  console.log('Job data:', job.data)
  console.log('Attempts made:', job.attemptsMade)
  console.log('Created at:', job.timestamp)
  console.log('Options:', job.opts)

  return { processed: true }
})
```

### Updating Progress

```typescript
queue.process(5, async (job) => {
  const items = job.data.items

  for (let i = 0; i < items.length; i++) {
    await processItem(items[i])

    // Update progress (0-100)
    const progress = Math.round((i + 1) / items.length * 100)
    await job.updateProgress(progress)
  }

  return { itemsProcessed: items.length }
})
```

### Returning Results

```typescript
queue.process(5, async (job) => {
  const result = await performTask(job.data)

  // Return value is stored with job
  return {
    success: true,
    output: result,
    processedAt: new Date().toISOString(),
  }
})

// Access result later
const completedJob = await queue.getJob('job-id')
console.log('Result:', completedJob.returnvalue)
```

### Throwing Errors

```typescript
queue.process(5, async (job) => {
  if (!job.data.requiredField) {
    throw new Error('Required field missing')
  }

  try {
    return await riskyOperation(job.data)
  } catch (error) {
    // Re-throw to trigger retry
    throw new Error(`Operation failed: ${error.message}`)
  }
})
```

## Worker Lifecycle

### Starting and Stopping

```typescript
const worker = new Worker(queue, 5, processor)

// Start processing
worker.start()

// Pause queue processing (finish current jobs)
await queue.pause({ waitForActive: true })

// Resume queue processing
await queue.resume()

// Stop gracefully (wait up to 10s for active jobs)
await worker.stop(10000)

// Force stop immediately (abort active jobs)
await worker.stop(0)
```

A job still running when the timeout ends is aborted and goes back to the queue without using up
an attempt, so another worker can run it from the start. Watch `job.signal` (or the handler's
second argument) and stop working when it aborts: a handler that ignores it may still be running
while the next worker has already picked the job up.

### Graceful Shutdown

```typescript
import { Queue, Worker } from '@stacksjs/bun-queue'

const queue = new Queue('tasks')
const worker = new Worker(queue, 10, processor)
worker.start()

// Handle shutdown signals
process.once('SIGTERM', async () => {
  console.log('Received SIGTERM, shutting down gracefully...')
  await worker.stop(30000)
  await queue.close()
  console.log('Worker shut down gracefully')
  process.exit(0)
})

process.once('SIGINT', async () => {
  console.log('Received SIGINT, shutting down...')
  await worker.stop(30000)
  await queue.close()
  process.exit(0)
})
```

## Event Handling

### Worker Events

```typescript
queue.events.on('jobActive', (jobId) => {
  console.log(`Job ${jobId} is now active`)
})

queue.events.on('jobCompleted', (jobId, result) => {
  console.log(`Job ${jobId} completed:`, result)
})

queue.events.on('jobFailed', (jobId, error) => {
  console.error(`Job ${jobId} failed:`, error)
})

queue.events.on('jobProgress', (jobId, progress) => {
  console.log(`Job ${jobId} progress: ${progress}%`)
})

queue.events.on('jobStalled', (jobId) => {
  console.warn(`Job ${jobId} stalled`)
})

queue.events.on('ready', () => {
  console.log('Queue ready to process jobs')
})

queue.events.on('error', (error) => {
  console.error('Queue error:', error)
})
```

## Multiple Workers

### Same Machine

Run multiple workers on the same machine:

```typescript
import { Queue, Worker } from '@stacksjs/bun-queue'

const queue = new Queue('tasks')

// Create multiple workers
const workers = Array.from({ length: 4 }, (_, i) => {
  const w = new Worker(queue, 5, async (job) => {
    console.log(`Worker ${i} processing job ${job.id}`)
    return await processJob(job)
  })
  w.start()
  return w
})

// Shutdown all workers
async function shutdownAll() {
  await Promise.all(workers.map(w => w.stop()))
  await queue.close()
}
```

### Distributed Workers

For distributed processing across machines:

```typescript
// worker-1.ts (Machine 1)
import { Queue, Worker } from '@stacksjs/bun-queue'

const queue = new Queue('tasks', {
  redis: { url: 'redis://shared-redis:6379' },
})

queue.process(10, processJob)
```

```typescript
// worker-2.ts (Machine 2)
import { Queue, Worker } from '@stacksjs/bun-queue'

const queue = new Queue('tasks', {
  redis: { url: 'redis://shared-redis:6379' },
})

queue.process(10, processJob)
```

## Job Processor Factory

Create specialized processors:

```typescript
import { Queue } from '@stacksjs/bun-queue'

interface ProcessorOptions {
  timeout: number
  retryOnError: boolean
}

function createProcessor(options: ProcessorOptions) {
  return async (job: Job) => {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), options.timeout)

    try {
      const result = await processWithSignal(job.data, controller.signal)
      return result
    } catch (error) {
      if (options.retryOnError) {
        throw error // Triggers retry
      }
      return { error: error.message, failed: true }
    } finally {
      clearTimeout(timeout)
    }
  }
}

const queue = new Queue('tasks')
queue.process(5, createProcessor({
  timeout: 30000,
  retryOnError: true,
}))
```

## Best Practices

### Error Handling

```typescript
queue.process(5, async (job) => {
  try {
    return await processJob(job.data)
  } catch (error) {
    // Log the error
    console.error(`Job ${job.id} error:`, error)

    // Optionally update job with error info
    job.stacktrace.push(error.stack)

    // Re-throw to trigger retry
    throw error
  }
})
```

### Resource Cleanup

```typescript
queue.process(5, async (job) => {
  const connection = await getConnection()

  try {
    const result = await connection.process(job.data)
    return result
  } finally {
    // Always cleanup resources
    await connection.close()
  }
})
```

### Idempotency

```typescript
queue.process(5, async (job) => {
  // Check if already processed
  const existing = await db.results.findByJobId(job.id)
  if (existing) {
    console.log(`Job ${job.id} already processed`)
    return existing
  }

  // Process the job
  const result = await processJob(job.data)

  // Store result with job ID for idempotency
  await db.results.create({
    jobId: job.id,
    result,
    processedAt: new Date(),
  })

  return result
})
```

## Next Steps

- Learn about [Failed Jobs](/guide/failed)
- Configure [Cron Jobs](/guide/cron)
- Explore [Rate Limiting](/guide/rate-limiting)
