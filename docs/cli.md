---
title: Command Line
description: Run workers and manage queues with the bun-queue command.
---

# Command Line

In a project with `@stacksjs/bun-queue` installed:

```bash
bunx bun-queue <command>
```

Add `--help` to a command to see its options. `bun-queue version` shows the installed version. Settings come from the `queue.config.ts` of your project, if there is one, see [Configuration](/configuration#global-configuration).

## Connection

These options say where the queues are. All commands have them:

| Option | Description |
|--------|-------------|
| `--driver <driver>` | `redis` (default), `valkey`, `dragonfly`, `database` or `memory` |
| `--url <url>` | Address of the server, instead of `REDIS_URL`, `VALKEY_URL` or `DRAGONFLY_URL` |
| `--db <path>` | File of the `database` driver |
| `--prefix <prefix>` | Start of the keys (default: `queue`) |

## Running Workers

```bash
bunx bun-queue work emails,reports:2 --jobs ./jobs.ts --concurrency 5
```

This works on two queues and takes twice as many jobs from `reports`. `--jobs` names the files that register your job classes and handlers.

| Option | Description |
|--------|-------------|
| `--connection <name>` | Queue connection/driver (redis, dragonfly, valkey, memory, database) |
| `--jobs <files>` | Comma-separated TS/JS files to import so JobBase classes and handlers register |
| `--require <files>` | Alias for --jobs |
| `--concurrency <count>` | Concurrent jobs per worker (default: 1) |
| `--timeout <ms>` | Job timeout in milliseconds (default: 60000, 0 = no timeout) |
| `--sleep <ms>` | Time in ms between two looks for jobs when idle, if Redis cannot tell about new ones (default: 50) |
| `--tries <count>` | Attempts for jobs that set none (default: 3) |
| `--retry-delay <ms>` | Time between attempts for jobs without a backoff (default: 1000, doubling) |
| `--memory <mb>` | Stop after a job once the process uses this many MB (default: 256, 0 = unlimited) |
| `--max-jobs <count>` | Stop after processing N jobs (default: 0 = unlimited) |
| `--max-time <seconds>` | Stop after running N seconds (default: 0 = unlimited) |
| `--strategy <mode>` | Multi-queue selection strategy (weighted, round-robin, priority) (default: weighted) |
| `--shutdown-timeout <ms>` | Graceful shutdown wait timeout in ms (default: 30000) |
| `--once` | Stop when the queue is empty |
| `--log-level <level>` | Log level (debug, info, warn, error, silent) (default: info) |
| `--log-format <format>` | Log format (text, json) (default: text) |

## Adding Jobs

```bash
bunx bun-queue enqueue emails '{"to":"user@example.com"}' --delay 5000
```

### enqueue

`bun-queue enqueue <queue> [data]`: Enqueue a JSON job payload onto a queue

| Option | Description |
|--------|-------------|
| `--data <json>` | JSON payload string (alternative to positional [data]) |
| `--delay <ms>` | Delay before processing in ms |
| `--priority <n>` | Job priority (higher number = higher priority) |
| `--attempts <count>` | Max attempts for this job |
| `--job-id <id>` | Explicit deduplicated job ID |
| `--json` | Output JSON |

## Managing Queues

### ping

`bun-queue ping [queue]`: Check connectivity to the configured queue backend

### status

`bun-queue status <queue>`: Show job counts and pause status for a queue

### pause

`bun-queue pause <queue>`: Pause job processing on a queue

| Option | Description |
|--------|-------------|
| `--json` | Output JSON |

### resume

`bun-queue resume <queue>`: Resume job processing on a queue

| Option | Description |
|--------|-------------|
| `--json` | Output JSON |

### drain

`bun-queue drain <queue>`: Remove pending waiting/prioritized (and optionally --delayed) jobs without touching active/completed/failed

| Option | Description |
|--------|-------------|
| `--delayed` | Also drain delayed jobs |
| `--json` | Output JSON |

### empty

`bun-queue empty <queue>`: Remove all jobs from a queue

| Option | Description |
|--------|-------------|
| `--json` | Output JSON |

### remove

`bun-queue remove <queue> <jobId>`: Remove a specific job from a queue

| Option | Description |
|--------|-------------|
| `--json` | Output JSON |

## Looking at Jobs

### jobs

`bun-queue jobs <queue>`: List jobs in a queue by status

| Option | Description |
|--------|-------------|
| `--status <status>` | Job status (waiting, active, completed, failed, delayed, paused, blocked) (default: waiting) |
| `--limit <count>` | Maximum jobs to display (default: 25) |

### inspect

`bun-queue inspect <queue> <jobId>`: Inspect a single job payload, options, state, and logs

## Dead Letters, Schedules and Metrics

```bash
bunx bun-queue dlq republish emails --id job_123
bunx bun-queue cron trigger emails --id digest
```

### dlq

`bun-queue dlq <action> <queue>`: Manage dead letter queue (actions: list, count, republish, prune, clear)

| Option | Description |
|--------|-------------|
| `--id <jobId>` | Job ID for single republish (omit to republish all) |
| `--max-age <ms>` | Max age in ms for dlq prune (in addition to expired ghost pruning) |
| `--json` | Output JSON |

### cron

`bun-queue cron <action> <queue>`: Manage cron schedules (actions: list, pause, resume, trigger, unschedule)

| Option | Description |
|--------|-------------|
| `--id <scheduleId>` | Schedule ID for pause/resume/trigger/unschedule |
| `--json` | Output JSON |

### metrics

`bun-queue metrics <queue>`: Show metrics snapshot (or Prometheus format with --prometheus)

| Option | Description |
|--------|-------------|
| `--prometheus` | Output in Prometheus text exposition format |

## Failed Jobs

Jobs that a worker gave up on, see [Failed Jobs](/guide/failed). `retry all` retries every one of them.

These commands also have `--table <name>` for the table of the `database` driver and `--failed-prefix <prefix>` for the keys on a server.

### failed

`bun-queue failed`: List failed jobs from FailedJobManager

| Option | Description |
|--------|-------------|
| `--limit <count>` | Maximum failed jobs to list |
| `--offset <count>` | Pagination offset (default: 0) |

### retry

`bun-queue retry <id>`: Retry a failed job by ID (or "all")

| Option | Description |
|--------|-------------|
| `--json` | Output JSON |

### forget

`bun-queue forget <id>`: Delete a single failed job record by ID

| Option | Description |
|--------|-------------|
| `--json` | Output JSON |

### flush

`bun-queue flush`: Delete all failed jobs (optionally older than --hours)

| Option | Description |
|--------|-------------|
| `--hours <hours>` | Only flush jobs older than N hours |
| `--json` | Output JSON |
