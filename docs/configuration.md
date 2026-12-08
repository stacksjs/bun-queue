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
    instanceId: process.env.INSTANCE_ID || 'worker-1',
    leaderElection: {
      heartbeatInterval: 5000,
      leaderTimeout: 30000
    },
    workCoordination: {
      pollInterval: 1000,
      keyPrefix: 'coordinator'
    }
  }
})
```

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
    onBeforeProcess: (job) => { /* start span using job.traceparent */ },
    onAfterProcess: (job, _result, durationMs) => { /* end span */ },
    onError: (job, err) => { /* record exception */ },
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

  // Distributed lock
  distributedLock: true,

  // Dead letter queue
  defaultDeadLetterOptions: {
    enabled: true,
    maxRetries: 5
  },

  // Horizontal scaling
  horizontalScaling: {
    enabled: true,
    instanceId: process.env.INSTANCE_ID || 'default',
    maxWorkersPerInstance: 10,
    jobsPerWorker: 5
  }
})
```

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
