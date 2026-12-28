---
title: Queue Configuration
description: Configure bun-queue with various options for Redis, rate limiting, metrics, and more.
---

# Queue Configuration

## Horizontal Scaling & Coordination

```typescript
import { Queue } from '@stacksjs/bun-queue'

const queue = new Queue('distributed-tasks', {
  horizontalScaling: {
    enabled: true,
    leaderElection: {
      heartbeatInterval: 5000,
      leaderTimeout: 30000
    },
    workCoordination: {
      pollInterval: 1000
    }
  }
})
```

Each instance gets a random `instanceId`. If you set it yourself, it must be different for every instance.

### Cluster Information

Get information about the cluster:

```typescript
// Check if this instance is the leader
const isLeader = queue.isLeader()

// Get current leader ID
const leaderId = await queue.getLeaderId()

// Get cluster information
const clusterInfo = await queue.getClusterInfo()
```

## Full Configuration Example

```typescript
import { Queue } from '@stacksjs/bun-queue'

const queue = new Queue('production-tasks', {
  // Storage driver: 'redis' (default) | 'dragonfly' | 'valkey' | 'database' | 'memory'
  driver: 'redis',

  // Redis connection (or dragonfly / valkey / database: { path } / memory: { store })
  redis: {
    url: process.env.REDIS_URL || 'redis://localhost:6379'
  },

  // Key prefix & optional Redis Cluster hash-tag wrapping
  prefix: 'myapp',
  clusterHashTags: false,

  // Queue capacity backpressure (optional)
  maxQueueSize: 50000,
  overflowPolicy: 'reject', // 'reject' | 'dropOldest'

  // OpenTelemetry / observability lifecycle hooks (optional)
  hooks: {
    onBeforeProcess: ({ job, trace }) => { /* start span using trace?.traceparent */ },
    onAfterProcess: ({ job, durationMs }) => { /* end span */ },
    onError: ({ job, error }) => { /* record exception */ },
  },

  // Logging
  verbose: true,
  logLevel: 'info',

  // Default job options
  defaultJobOptions: {
    attempts: 3,
    backoff: {
      type: 'exponential',
      delay: 2000
    },
    removeOnComplete: 100, // Keep last 100 completed jobs
    removeOnFail: false,
    timeout: 30000
  },

  // Rate limiting
  limiter: {
    max: 1000,
    duration: 60000
  },

  // Metrics
  metrics: {
    enabled: true,
    collectInterval: 10000
  },

  // Stalled jobs
  stalledJobCheckInterval: 30000,
  maxStalledJobRetries: 3,
  stalledThreshold: 30000, // An active job is stalled after this long without a heartbeat

  // Provide a lock through queue.getLock() (default)
  distributedLock: true,

  // Dead letter queue
  defaultDeadLetterOptions: {
    enabled: true,
    maxRetries: 5
  },

  // Horizontal scaling
  horizontalScaling: {
    enabled: true,
    maxWorkersPerInstance: 10,
    jobsPerWorker: 5
  }
})
```

## Global Configuration

Settings that every queue shares go into a `queue.config.ts` in the root of your project, in the same format as the options of a queue:

```typescript
import type { QueueConfig } from '@stacksjs/bun-queue'

export default {
  redis: { url: 'redis://localhost:6379' },
  prefix: 'myapp',
  maxQueueSize: 50000
} satisfies QueueConfig
```

The CLI reads that file by itself. Your application loads it once, before it creates queues:

```typescript
import { getConfig, Queue, setConfig } from '@stacksjs/bun-queue'

await getConfig()

// Or set things in code; this wins over the file
setConfig({ logLevel: 'warn' })

const queue = new Queue('emails') // Uses the settings above
```

Options that you give a queue win over the global ones, setting by setting. A queue with its own server, database file or client uses that one only and never mixes it with the global one.

## Queue Management

### Pause and Resume

```typescript
// Pause the queue
await queue.pause()

// Resume the queue
await queue.resume()
```

### Health Check

```typescript
// Check Redis connection
const isHealthy = await queue.ping()
console.log('Queue healthy:', isHealthy)
```

### Close Queue (or Explicit Resource Management)

```typescript
// Gracefully close the queue
await queue.close()

// Or use Explicit Resource Management (Symbol.asyncDispose)
{
  await using tempQueue = new Queue('ephemeral', { driver: 'memory' })
  await tempQueue.add({ task: 'cleanup' })
} // tempQueue.close() is called automatically on scope exit
```
