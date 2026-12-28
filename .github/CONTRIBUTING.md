# Contributing

Thank you for taking the time to contribute to bun-queue ❤️

## Setup

You need [Bun](https://bun.sh) and, for the tests with a real server, Redis.

```bash
git clone https://github.com/stacksjs/bun-queue.git
cd bun-queue
bun install
bun run build
```

- `packages/bun-queue` is the queue, its workers and the CLI
- `packages/devtools` is the dashboard, built with [stx](https://github.com/stacksjs/stx)
- `docs` is the documentation

## Making Changes

Every Lua script in `packages/bun-queue/src/commands/scripts.ts` has a counterpart in `src/drivers/script-executor.ts` for the memory and SQLite drivers. Change both, and test with `describeBackends()` from `test/backends.ts`, which runs a test with every driver.

To see your changes in the dashboard, start it with made-up queues:

```bash
bun packages/devtools/src/cli.ts --demo
```

## Testing

```bash
bun test                                       # memory and SQLite
REDIS_URL=redis://127.0.0.1:6379/15 bun test   # and Redis, use an empty database
bun run typecheck
bun run lint
```

Please add a test that fails without your change.

## Commits and Pull Requests

Use [semantic commit messages](https://www.conventionalcommits.org), such as `fix(core): keep the order of delayed jobs`. The changelog is made from them. Then open a pull request against `main`.
