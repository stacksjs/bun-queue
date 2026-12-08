---
title: Install
description: Install bun-queue and its dependencies.
---

# Installation

## Requirements

- [Bun](https://bun.sh) v1.2 or higher
- Redis, Dragonfly, or Valkey for distributed queues (optional — `memory` and `database` SQLite drivers require no external server)

## Install the Package

```bash
bun add @stacksjs/bun-queue
```

For the optional real-time monitoring dashboard:

```bash
bun add @stacksjs/bun-queue-dashboard
```

## Quick Start

```typescript
import { Queue } from '@stacksjs/bun-queue'

// Use Redis (default) or pass driver: 'memory' / 'database' for local development
const queue = new Queue('emails', {
  driver: process.env.REDIS_URL ? 'redis' : 'memory',
})

await queue.add({ to: 'user@example.com', subject: 'Welcome!' })

queue.process(5, async (job) => {
  console.log('Sending email to', job.data.to)
  return { sent: true }
})
```
