---
title: Configuration File
description: Configure bun-queue using a configuration file.
---

# Configuration File

`@stacksjs/bun-queue` uses [`bunfig`](https://github.com/stacksjs/bunfig) to automatically load configuration from `queue.config.ts` (or `queue.config.js` / `.config/queue.ts`) in your project root.

## Example `queue.config.ts`

```typescript
import type { QueueConfig } from '@stacksjs/bun-queue'

const config: QueueConfig = {
  verbose: false,
  driver: 'redis', // 'redis' | 'dragonfly' | 'valkey' | 'memory' | 'database'
  prefix: 'myapp',
  redis: {
    url: process.env.REDIS_URL || 'redis://localhost:6379',
  },
  defaultJobOptions: {
    attempts: 3,
    backoff: {
      type: 'exponential',
      delay: 1000,
    },
    timeout: 30000,
    removeOnComplete: 100,
    removeOnFail: false,
  },
  metrics: {
    enabled: true,
    collectInterval: 10000,
  },
  defaultDeadLetterOptions: {
    enabled: true,
    maxRetries: 3,
    queueSuffix: '-dead-letter',
    removeFromOriginalQueue: true,
  },
}

export default config
```

## Loading and Overriding Configuration at Runtime

```typescript
import { getConfig, setConfig } from '@stacksjs/bun-queue'

// Load merged configuration from queue.config.ts + defaults
const current = await getConfig()

// Override configuration programmatically
setConfig({
  verbose: true,
  driver: 'memory',
})
```

## Environment Variables

- `DRAGONFLY_URL`: Dragonfly connection URL (takes precedence when using `driver: 'dragonfly'`)
- `VALKEY_URL`: Valkey connection URL (takes precedence when using `driver: 'valkey'`)
- `REDIS_URL`: Redis connection URL (defaults to `redis://localhost:6379`)
