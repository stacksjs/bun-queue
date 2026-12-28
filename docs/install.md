---
title: Install
description: Install bun-queue and its dependencies.
---

# Installation

## Requirements

- [Bun](https://bun.sh) v1.2.23 or higher (v1.3.10 for the dashboard)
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

## Upgrading a SQLite Database

Versions after 0.1.12 store lists, hashes, sets and sorted sets in rows instead of one JSON value each, so that adding a job takes as long with 50,000 waiting as with none. A database of an older version is converted when it is first opened. Stop all processes that use the older version before that: it cannot read the new tables, and fails with an error once the old one is gone.
