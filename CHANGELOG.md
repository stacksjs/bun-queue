[Compare changes](https://github.com/stacksjs/bun-queue/compare/v0.1.11...v0.1.12)

## 🐛 Bug Fixes

- **core**: keep a queue paused across the upgrade from 0.1.10 ([6a2863b](https://github.com/stacksjs/bun-queue/commit/6a2863b)) _(by Chris)_

## Contributors

- _Chris_

[Compare changes](https://github.com/stacksjs/bun-queue/compare/v0.1.10...v0.1.11)

## ✨ Features

- **core**: add Symbol.asyncDispose, TTL deduplication, job TTL, cancelJob, maxQueueSize, OTel hooks, and FlowProducer ([7651ba2](https://github.com/stacksjs/bun-queue/commit/7651ba2)) _(by Chris)_
- **devtools**: upgrade realtime WS reconnect, flicker-free stores, live pages, job editor/logs, and WCAG AA ([8fb5856](https://github.com/stacksjs/bun-queue/commit/8fb5856)) _(by Chris)_
- **devtools**: upgrade realtime UI, add queue/DLQ/cron/bulk controls, and fix mobile/a11y bugs ([bce7966](https://github.com/stacksjs/bun-queue/commit/bce7966)) _(by Chris)_
- **bun-queue**: upgrade core queue, worker throughput, native priority, AbortSignal, and locks ([65f763c](https://github.com/stacksjs/bun-queue/commit/65f763c)) _(by Chris)_
- **bun-queue**: bundle EVALSHA Lua scripts and implement real memory/database drivers ([830cc9a](https://github.com/stacksjs/bun-queue/commit/830cc9a)) _(by Chris)_
- **bun-queue**: add first-class dragonfly and valkey driver support ([47eb372](https://github.com/stacksjs/bun-queue/commit/47eb372)) _(by Chris)_

## 🐛 Bug Fixes

- **types**: narrow QueueHooks job and result generics ([51c4645](https://github.com/stacksjs/bun-queue/commit/51c4645)) _(by Chris Breuer)_
- **devtools**: fix cron/workers APIs, add logs/data/trigger/healthz/prometheus, and optimize pagination & SSR caching ([8259830](https://github.com/stacksjs/bun-queue/commit/8259830)) _(by Chris)_
- **cli**: harden failed jobs, DLQ, batch processor, services, and CLI prefix separation ([fc1dac8](https://github.com/stacksjs/bun-queue/commit/fc1dac8)) _(by Chris)_
- **workers**: harden QueueWorker, JobBase, JobProcessor, Middleware, QueueManager, Logger, and config ([58b9ff2](https://github.com/stacksjs/bun-queue/commit/58b9ff2)) _(by Chris)_
- **api**: cross-process Bus.batch + withConcurrency, ShouldBeUnique lock, pre-claim QueueGroup, and dispatchChain ([2379bfd](https://github.com/stacksjs/bun-queue/commit/2379bfd)) _(by Chris)_
- **scheduling**: handle DST fall-back, weekday wrap-around, cron persistence, and leader fencing ([4b9a9d7](https://github.com/stacksjs/bun-queue/commit/4b9a9d7)) _(by Chris)_
- **core**: preserve priority transitions, atomic fencing, pending-deps, and worker lease safety ([c5dff5f](https://github.com/stacksjs/bun-queue/commit/c5dff5f)) _(by Chris)_
- **core**: atomic startJob/drainBatch, error propagation, and SQLite/Memory driver fixes ([a7d7df3](https://github.com/stacksjs/bun-queue/commit/a7d7df3)) _(by Chris)_
- **devtools**: harden server security, request limits, WS tokens, and CSP ([499748a](https://github.com/stacksjs/bun-queue/commit/499748a)) _(by Chris)_
- **devtools**: unify single-port HTTP+WS server, enforce WS/CSRF/headers security, and upgrade APIs ([b665470](https://github.com/stacksjs/bun-queue/commit/b665470)) _(by Chris)_
- **bun-queue**: harden events, cron, leader election, coordinator, DLQ, groups, batch, cleanup, and metrics ([e4bd8ec](https://github.com/stacksjs/bun-queue/commit/e4bd8ec)) _(by Chris)_
- **devtools**: repair broken templates, fix XSS and chart/D3 leaks, remove dead duplicates ([bbf90c2](https://github.com/stacksjs/bun-queue/commit/bbf90c2)) _(by Chris)_
- **devtools**: enforce auth/CSRF, fix 14 TS errors, wire real Redis APIs, and harden CLI ([fb084de](https://github.com/stacksjs/bun-queue/commit/fb084de)) _(by Chris)_
- **bun-queue**: fix core queue ordering, atomicity, retries, priority, stalled recovery, and locks ([6eb7507](https://github.com/stacksjs/bun-queue/commit/6eb7507)) _(by Chris)_
- **bun-queue**: overhaul scheduling, leader election, coordination, DLQ, groups, metrics, and events ([b142aca](https://github.com/stacksjs/bun-queue/commit/b142aca)) _(by Chris)_

## ⚡ Performance Improvements

- add benchmark suite, optimize worker microtask wake, fix failed-dep race, and repair all examples ([2e24eef](https://github.com/stacksjs/bun-queue/commit/2e24eef)) _(by Chris)_
- **bun-queue**: optimize memory and SQLite drivers and harden Lua script fencing ([d6e1530](https://github.com/stacksjs/bun-queue/commit/d6e1530)) _(by Chris)_

## ♻️ Code Refactoring

- **bun-queue**: harden high-level API, Bus.batch, middleware, QueueWorker, failed jobs, and CLI ([d1918d0](https://github.com/stacksjs/bun-queue/commit/d1918d0)) _(by Chris)_
- **bun-queue**: streamline high-level API, registry, middleware, workers, failed jobs, and CLI ([a4508e8](https://github.com/stacksjs/bun-queue/commit/a4508e8)) _(by Chris)_

## 📝 Documentation

- overhaul API reference, guide accuracy, drivers, and internal links ([403332a](https://github.com/stacksjs/bun-queue/commit/403332a)) _(by Chris)_
- fix BunPress navigation, deduplicate guides, and document new drivers, CLI, and dashboard ([49ca628](https://github.com/stacksjs/bun-queue/commit/49ca628)) _(by Chris)_
- repair truncated docs, update package imports, add DLQ example, and fix lint warnings ([435005e](https://github.com/stacksjs/bun-queue/commit/435005e)) _(by Chris)_

## 💄 Styles

- **devtools**: sort Tailwind classes and clean stray config declaration on build ([888c56f](https://github.com/stacksjs/bun-queue/commit/888c56f)) _(by Chris)_

## ✅ Tests

- add comprehensive suites for CLI, SQLite persistence, Lua parity, middleware, core features, and live dashboard HTTP+WS ([06bdddd](https://github.com/stacksjs/bun-queue/commit/06bdddd)) _(by Chris)_
- add comprehensive unit and integration suites for bun-queue and devtools ([133ad04](https://github.com/stacksjs/bun-queue/commit/133ad04)) _(by Chris)_

## 🔧 Chores

- **build**: fix packaging, scripts.d.ts emit, benchmarks, live-Redis tests, and CI/CD ([bb394cf](https://github.com/stacksjs/bun-queue/commit/bb394cf)) _(by Chris)_
- upgrade build splitting, packaging, devtools tsconfig, and CI matrix ([8c45915](https://github.com/stacksjs/bun-queue/commit/8c45915)) _(by Chris)_
- fix packaging dependencies, CLI build, CI checks, and remove renovate.json ([19ebe7c](https://github.com/stacksjs/bun-queue/commit/19ebe7c)) _(by Chris)_

## Contributors

- _Chris_
- _Chris Breuer_

[Compare changes](https://github.com/stacksjs/bun-queue/compare/v0.1.9...v0.1.10)

## 🐛 Bug Fixes

- **dashboard**: leave dependencies external in the library build ([e63be4f](https://github.com/stacksjs/bun-queue/commit/e63be4f)) _(by Chris)_
- **build**: build the dashboard package along with bun-queue ([e8824ce](https://github.com/stacksjs/bun-queue/commit/e8824ce)) _(by Chris)_
- **dashboard**: restore serveDashboard so the CLI starts, and ship what it serves ([cd7731a](https://github.com/stacksjs/bun-queue/commit/cd7731a)) _(by Chris)_

## Contributors

- _Chris_

[Compare changes](https://github.com/stacksjs/bun-queue/compare/v0.1.8...v0.1.9)

## 🐛 Bug Fixes

- **worker**: heartbeat running jobs so a long job is not run twice ([37cae6b](https://github.com/stacksjs/bun-queue/commit/37cae6b)) _(by Chris)_
- **release**: point the release script at @stacksjs/bumpx ([3fd9f0f](https://github.com/stacksjs/bun-queue/commit/3fd9f0f)) _(by Chris)_
- **docs**: use the config keys bunpress actually has ([94b7272](https://github.com/stacksjs/bun-queue/commit/94b7272)) _(by Chris)_

## 💚 Continuous Integration

- name the Pantry publish token PANTRY_TOKEN ([9427958](https://github.com/stacksjs/bun-queue/commit/9427958)) _(by Chris)_

## 🔧 Chores

- run @stacksjs/logsmith, not the unrelated npm 'logsmith' ([0e5c737](https://github.com/stacksjs/bun-queue/commit/0e5c737)) _(by Chris)_
- release through @stacksjs/bumpx, not the unrelated npm 'bumpx' ([ef0fb1b](https://github.com/stacksjs/bun-queue/commit/ef0fb1b)) _(by Chris)_

## Contributors

- _Chris_

[Compare changes](https://github.com/stacksjs/bun-queue/compare/v0.1.7...v0.1.8)

## 🐛 Bug Fixes

- **worker**: treat job-class backoff entries as milliseconds ([d1fa98c](https://github.com/stacksjs/bun-queue/commit/d1fa98c)) _(by Chris <chrisbreuer93@gmail.com>)_
- **backoff**: accept a per-attempt backoff schedule in JobOptions ([afc0982](https://github.com/stacksjs/bun-queue/commit/afc0982)) _(by Chris <chrisbreuer93@gmail.com>)_

## 📚 Documentation

- link the community as stacksjs.com/discord ([214d73c](https://github.com/stacksjs/bun-queue/commit/214d73c)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧹 Chores

- release v0.1.8 ([ccfa6e1](https://github.com/stacksjs/bun-queue/commit/ccfa6e1)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/bun-queue/compare/v0.1.6...v0.1.7)

## 🐛 Bug Fixes

- **release**: decouple npm and native artifacts ([53fa759](https://github.com/stacksjs/bun-queue/commit/53fa759)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧹 Chores

- release v0.1.7 ([93237ec](https://github.com/stacksjs/bun-queue/commit/93237ec)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/bun-queue/compare/v0.1.5...v0.1.6)

## 🐛 Bug Fixes

- **publish**: retain Redis command assets ([b1d56a8](https://github.com/stacksjs/bun-queue/commit/b1d56a8)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧹 Chores

- release v0.1.6 ([52e2bc4](https://github.com/stacksjs/bun-queue/commit/52e2bc4)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/bun-queue/compare/v0.1.4...v0.1.5)

## 🐛 Bug Fixes

- **build**: target the publishable workspace ([a9d3925](https://github.com/stacksjs/bun-queue/commit/a9d3925)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧹 Chores

- release v0.1.5 ([b89f284](https://github.com/stacksjs/bun-queue/commit/b89f284)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/bun-queue/compare/v0.1.3...v0.1.4)

## 🐛 Bug Fixes

- **ci**: typecheck package verification before build ([7923c74](https://github.com/stacksjs/bun-queue/commit/7923c74)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧹 Chores

- release v0.1.4 ([963d4cd](https://github.com/stacksjs/bun-queue/commit/963d4cd)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/bun-queue/compare/v0.1.2...v0.1.3)

## 🐛 Bug Fixes

- **build**: publish Redis command assets ([e20745a](https://github.com/stacksjs/bun-queue/commit/e20745a)) _(by Chris <chrisbreuer93@gmail.com>)_
- **queue**: make initialization and shutdown deterministic ([484afc8](https://github.com/stacksjs/bun-queue/commit/484afc8)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧹 Chores

- release v0.1.3 ([47314cb](https://github.com/stacksjs/bun-queue/commit/47314cb)) _(by Chris <chrisbreuer93@gmail.com>)_
- **deps**: declare bun ^1.3.14 in deps.yaml ([84a72b7](https://github.com/stacksjs/bun-queue/commit/84a72b7)) _(by Chris <chrisbreuer93@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_

[Compare changes](https://github.com/stacksjs/bun-queue/compare/v0.1.1...v0.1.2)

## 🐛 Bug Fixes

- **build**: emit flat dist/index.js and minify library bundle ([808ebae](https://github.com/stacksjs/bun-queue/commit/808ebae)) _(by Chris <chrisbreuer93@gmail.com>)_
- **pkg**: resolve @stacksjs/bun-queue exports to built dist ([7c24a31](https://github.com/stacksjs/bun-queue/commit/7c24a31)) _(by Chris <chrisbreuer93@gmail.com>)_

## 🧹 Chores

- release v0.1.2 ([2cb8e3d](https://github.com/stacksjs/bun-queue/commit/2cb8e3d)) _(by Chris <chrisbreuer93@gmail.com>)_
- upgrade to TypeScript 7 ([a2eec91](https://github.com/stacksjs/bun-queue/commit/a2eec91)) _(by Chris <chrisbreuer93@gmail.com>)_
- **deps**: refresh bun.lock to pick up pickier 0.1.37 ([245729e](https://github.com/stacksjs/bun-queue/commit/245729e)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- **deps**: bump stx and ts-cloud packages to latest ([0a17439](https://github.com/stacksjs/bun-queue/commit/0a17439)) _(by glennmichael123 <gtorregosa@gmail.com>)_

## Contributors

- _Chris <chrisbreuer93@gmail.com>_
- _glennmichael123 <gtorregosa@gmail.com>_

[Compare changes](https://github.com/stacksjs/bun-queue/compare/v0.0.1...v0.1.0)

### 🧹 Chores

- release v0.1.0 ([03e8310](https://github.com/stacksjs/bun-queue/commit/03e8310)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([a9441d3](https://github.com/stacksjs/bun-queue/commit/a9441d3)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([d0c5bca](https://github.com/stacksjs/bun-queue/commit/d0c5bca)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([db93269](https://github.com/stacksjs/bun-queue/commit/db93269)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([60c5ccf](https://github.com/stacksjs/bun-queue/commit/60c5ccf)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([bcbe71e](https://github.com/stacksjs/bun-queue/commit/bcbe71e)) _(by Chris <chrisbreuer93@gmail.com>)_
- exclude docs from typecheck ([5c2a390](https://github.com/stacksjs/bun-queue/commit/5c2a390)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([ca0eb3e](https://github.com/stacksjs/bun-queue/commit/ca0eb3e)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([e8890da](https://github.com/stacksjs/bun-queue/commit/e8890da)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([cb82c9f](https://github.com/stacksjs/bun-queue/commit/cb82c9f)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([10fbf5c](https://github.com/stacksjs/bun-queue/commit/10fbf5c)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([df647d1](https://github.com/stacksjs/bun-queue/commit/df647d1)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([679a584](https://github.com/stacksjs/bun-queue/commit/679a584)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([a976b63](https://github.com/stacksjs/bun-queue/commit/a976b63)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([e2b54c8](https://github.com/stacksjs/bun-queue/commit/e2b54c8)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([db292c6](https://github.com/stacksjs/bun-queue/commit/db292c6)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([7d615fe](https://github.com/stacksjs/bun-queue/commit/7d615fe)) _(by glennmichael123 <gtorregosa@gmail.com>)_

### Contributors

- _Chris <chrisbreuer93@gmail.com>_
- _glennmichael123 <gtorregosa@gmail.com>_

[Compare changes](https://github.com/stacksjs/bun-queue/compare/v0.0.1...HEAD)

### 🧹 Chores

- wip ([a9441d3](https://github.com/stacksjs/bun-queue/commit/a9441d3)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([d0c5bca](https://github.com/stacksjs/bun-queue/commit/d0c5bca)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([db93269](https://github.com/stacksjs/bun-queue/commit/db93269)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([60c5ccf](https://github.com/stacksjs/bun-queue/commit/60c5ccf)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([bcbe71e](https://github.com/stacksjs/bun-queue/commit/bcbe71e)) _(by Chris <chrisbreuer93@gmail.com>)_
- exclude docs from typecheck ([5c2a390](https://github.com/stacksjs/bun-queue/commit/5c2a390)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([ca0eb3e](https://github.com/stacksjs/bun-queue/commit/ca0eb3e)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([e8890da](https://github.com/stacksjs/bun-queue/commit/e8890da)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([cb82c9f](https://github.com/stacksjs/bun-queue/commit/cb82c9f)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([10fbf5c](https://github.com/stacksjs/bun-queue/commit/10fbf5c)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([df647d1](https://github.com/stacksjs/bun-queue/commit/df647d1)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([679a584](https://github.com/stacksjs/bun-queue/commit/679a584)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([a976b63](https://github.com/stacksjs/bun-queue/commit/a976b63)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([e2b54c8](https://github.com/stacksjs/bun-queue/commit/e2b54c8)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([db292c6](https://github.com/stacksjs/bun-queue/commit/db292c6)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([7d615fe](https://github.com/stacksjs/bun-queue/commit/7d615fe)) _(by glennmichael123 <gtorregosa@gmail.com>)_

### Contributors

- _Chris <chrisbreuer93@gmail.com>_
- _glennmichael123 <gtorregosa@gmail.com>_

### 🧹 Chores

- release v0.0.1 ([fa4c8ee](https://github.com/stacksjs/bun-queue/commit/fa4c8ee)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- release v0.0.1 ([118e8d7](https://github.com/stacksjs/bun-queue/commit/118e8d7)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([12d8d97](https://github.com/stacksjs/bun-queue/commit/12d8d97)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([631b555](https://github.com/stacksjs/bun-queue/commit/631b555)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- **deps**: update all non-major dependencies (#734) ([c74e4b5](https://github.com/stacksjs/bun-queue/commit/c74e4b5)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#734](https://github.com/stacksjs/bun-queue/issues/734), [#734](https://github.com/stacksjs/bun-queue/issues/734))
- **deps**: update dependency vue-tsc to 3.2.4 (#659) ([5b6a430](https://github.com/stacksjs/bun-queue/commit/5b6a430)) _(by Chris <chrisbreuer93@gmail.com>)_ ([#659](https://github.com/stacksjs/bun-queue/issues/659), [#659](https://github.com/stacksjs/bun-queue/issues/659))
- **deps**: update dependency vue-router to 5.0.2 (#658) ([eb046d9](https://github.com/stacksjs/bun-queue/commit/eb046d9)) _(by Chris <chrisbreuer93@gmail.com>)_ ([#658](https://github.com/stacksjs/bun-queue/issues/658), [#658](https://github.com/stacksjs/bun-queue/issues/658))
- **deps**: update dependency @vitejs/plugin-vue to 6.0.4 (#657) ([b3ec970](https://github.com/stacksjs/bun-queue/commit/b3ec970)) _(by Chris <chrisbreuer93@gmail.com>)_ ([#657](https://github.com/stacksjs/bun-queue/issues/657), [#657](https://github.com/stacksjs/bun-queue/issues/657))
- **deps**: update dependency vue-router to v5 (#160) ([671e779](https://github.com/stacksjs/bun-queue/commit/671e779)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#160](https://github.com/stacksjs/bun-queue/issues/160), [#160](https://github.com/stacksjs/bun-queue/issues/160))
- release v0.0.1 ([f0a90ad](https://github.com/stacksjs/bun-queue/commit/f0a90ad)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([16f09fc](https://github.com/stacksjs/bun-queue/commit/16f09fc)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([5a9714f](https://github.com/stacksjs/bun-queue/commit/5a9714f)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([b7e5704](https://github.com/stacksjs/bun-queue/commit/b7e5704)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([4ea8161](https://github.com/stacksjs/bun-queue/commit/4ea8161)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([43f06ad](https://github.com/stacksjs/bun-queue/commit/43f06ad)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([aa39ed1](https://github.com/stacksjs/bun-queue/commit/aa39ed1)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([c7ee95d](https://github.com/stacksjs/bun-queue/commit/c7ee95d)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- **deps**: update all non-major dependencies (#52) ([c067652](https://github.com/stacksjs/bun-queue/commit/c067652)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#52](https://github.com/stacksjs/bun-queue/issues/52), [#52](https://github.com/stacksjs/bun-queue/issues/52))
- **deps**: update actions/cache action to v5 (#54) ([a8c90e6](https://github.com/stacksjs/bun-queue/commit/a8c90e6)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#54](https://github.com/stacksjs/bun-queue/issues/54), [#54](https://github.com/stacksjs/bun-queue/issues/54))
- wip ([576934b](https://github.com/stacksjs/bun-queue/commit/576934b)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([78ca4d2](https://github.com/stacksjs/bun-queue/commit/78ca4d2)) _(by Chris <chrisbreuer93@gmail.com>)_
- **deps**: update dependency better-dx to ^0.2.4 (#48) ([ef71ef0](https://github.com/stacksjs/bun-queue/commit/ef71ef0)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#48](https://github.com/stacksjs/bun-queue/issues/48), [#48](https://github.com/stacksjs/bun-queue/issues/48))
- **deps**: update all non-major dependencies (#45) ([20827e5](https://github.com/stacksjs/bun-queue/commit/20827e5)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#45](https://github.com/stacksjs/bun-queue/issues/45), [#45](https://github.com/stacksjs/bun-queue/issues/45))
- **deps**: update actions/checkout action to v6 (#47) ([3e33ee7](https://github.com/stacksjs/bun-queue/commit/3e33ee7)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#47](https://github.com/stacksjs/bun-queue/issues/47), [#47](https://github.com/stacksjs/bun-queue/issues/47))
- **deps**: update dependency @unocss/reset to ^66.5.7 (#43) ([f1cb263](https://github.com/stacksjs/bun-queue/commit/f1cb263)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#43](https://github.com/stacksjs/bun-queue/issues/43), [#43](https://github.com/stacksjs/bun-queue/issues/43))
- **deps**: update all non-major dependencies (#39) ([4cb63d4](https://github.com/stacksjs/bun-queue/commit/4cb63d4)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#39](https://github.com/stacksjs/bun-queue/issues/39), [#39](https://github.com/stacksjs/bun-queue/issues/39))
- wip ([43e4085](https://github.com/stacksjs/bun-queue/commit/43e4085)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([e705718](https://github.com/stacksjs/bun-queue/commit/e705718)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([5149131](https://github.com/stacksjs/bun-queue/commit/5149131)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([9bb6946](https://github.com/stacksjs/bun-queue/commit/9bb6946)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- **deps**: update dependency vite to v7 (#11) ([c59e0a5](https://github.com/stacksjs/bun-queue/commit/c59e0a5)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#11](https://github.com/stacksjs/bun-queue/issues/11), [#11](https://github.com/stacksjs/bun-queue/issues/11))
- **deps**: update actions/checkout action to v5 (#13) ([8ba17bf](https://github.com/stacksjs/bun-queue/commit/8ba17bf)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#13](https://github.com/stacksjs/bun-queue/issues/13), [#13](https://github.com/stacksjs/bun-queue/issues/13))
- **deps**: update all non-major dependencies (#7) ([227bd13](https://github.com/stacksjs/bun-queue/commit/227bd13)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#7](https://github.com/stacksjs/bun-queue/issues/7), [#7](https://github.com/stacksjs/bun-queue/issues/7))
- wip ([72b5318](https://github.com/stacksjs/bun-queue/commit/72b5318)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([0076af6](https://github.com/stacksjs/bun-queue/commit/0076af6)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([29b76eb](https://github.com/stacksjs/bun-queue/commit/29b76eb)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([d540271](https://github.com/stacksjs/bun-queue/commit/d540271)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([065aeb8](https://github.com/stacksjs/bun-queue/commit/065aeb8)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([5b41099](https://github.com/stacksjs/bun-queue/commit/5b41099)) _(by Chris <chrisbreuer93@gmail.com>)_
- update tools ([ae152b7](https://github.com/stacksjs/bun-queue/commit/ae152b7)) _(by Adelino Ngomacha <adelinob335@gmail.com>)_
- update tools ([520c4f3](https://github.com/stacksjs/bun-queue/commit/520c4f3)) _(by Adelino Ngomacha <adelinob335@gmail.com>)_
- **deps**: update all non-major dependencies (#3) ([e6c1351](https://github.com/stacksjs/bun-queue/commit/e6c1351)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#3](https://github.com/stacksjs/bun-queue/issues/3), [#3](https://github.com/stacksjs/bun-queue/issues/3))
- wip ([cc596ba](https://github.com/stacksjs/bun-queue/commit/cc596ba)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([8eb1ef1](https://github.com/stacksjs/bun-queue/commit/8eb1ef1)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([78f4766](https://github.com/stacksjs/bun-queue/commit/78f4766)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([5789ce9](https://github.com/stacksjs/bun-queue/commit/5789ce9)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([b83f35c](https://github.com/stacksjs/bun-queue/commit/b83f35c)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([fc5b287](https://github.com/stacksjs/bun-queue/commit/fc5b287)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([4fbdf26](https://github.com/stacksjs/bun-queue/commit/4fbdf26)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([64cf43d](https://github.com/stacksjs/bun-queue/commit/64cf43d)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([18c680e](https://github.com/stacksjs/bun-queue/commit/18c680e)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([71fddf7](https://github.com/stacksjs/bun-queue/commit/71fddf7)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([ab2cb74](https://github.com/stacksjs/bun-queue/commit/ab2cb74)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([82554ed](https://github.com/stacksjs/bun-queue/commit/82554ed)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([a948214](https://github.com/stacksjs/bun-queue/commit/a948214)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([090bbb9](https://github.com/stacksjs/bun-queue/commit/090bbb9)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([660c1a5](https://github.com/stacksjs/bun-queue/commit/660c1a5)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([1b4e662](https://github.com/stacksjs/bun-queue/commit/1b4e662)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([f995e02](https://github.com/stacksjs/bun-queue/commit/f995e02)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([eb19ddf](https://github.com/stacksjs/bun-queue/commit/eb19ddf)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([527b0b8](https://github.com/stacksjs/bun-queue/commit/527b0b8)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([850509a](https://github.com/stacksjs/bun-queue/commit/850509a)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([bef9330](https://github.com/stacksjs/bun-queue/commit/bef9330)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([fe8763d](https://github.com/stacksjs/bun-queue/commit/fe8763d)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([797f589](https://github.com/stacksjs/bun-queue/commit/797f589)) _(by Chris <chrisbreuer93@gmail.com>)_
- initial commit ([0667d7d](https://github.com/stacksjs/bun-queue/commit/0667d7d)) _(by Chris <chrisbreuer93@gmail.com>)_

### 📄 Miscellaneous

- Update release.yml ([f84baf9](https://github.com/stacksjs/bun-queue/commit/f84baf9)) _(by glennmichael123 <gtorregosa@gmail.com>)_

### Contributors

- _Adelino Ngomacha <adelinob335@gmail.com>_
- _Chris <chrisbreuer93@gmail.com>_
- _[renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot])_
- _glennmichael123 <gtorregosa@gmail.com>_

### 🧹 Chores

- release v0.0.1 ([118e8d7](https://github.com/stacksjs/bun-queue/commit/118e8d7)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([12d8d97](https://github.com/stacksjs/bun-queue/commit/12d8d97)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([631b555](https://github.com/stacksjs/bun-queue/commit/631b555)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- **deps**: update all non-major dependencies (#734) ([c74e4b5](https://github.com/stacksjs/bun-queue/commit/c74e4b5)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#734](https://github.com/stacksjs/bun-queue/issues/734), [#734](https://github.com/stacksjs/bun-queue/issues/734))
- **deps**: update dependency vue-tsc to 3.2.4 (#659) ([5b6a430](https://github.com/stacksjs/bun-queue/commit/5b6a430)) _(by Chris <chrisbreuer93@gmail.com>)_ ([#659](https://github.com/stacksjs/bun-queue/issues/659), [#659](https://github.com/stacksjs/bun-queue/issues/659))
- **deps**: update dependency vue-router to 5.0.2 (#658) ([eb046d9](https://github.com/stacksjs/bun-queue/commit/eb046d9)) _(by Chris <chrisbreuer93@gmail.com>)_ ([#658](https://github.com/stacksjs/bun-queue/issues/658), [#658](https://github.com/stacksjs/bun-queue/issues/658))
- **deps**: update dependency @vitejs/plugin-vue to 6.0.4 (#657) ([b3ec970](https://github.com/stacksjs/bun-queue/commit/b3ec970)) _(by Chris <chrisbreuer93@gmail.com>)_ ([#657](https://github.com/stacksjs/bun-queue/issues/657), [#657](https://github.com/stacksjs/bun-queue/issues/657))
- **deps**: update dependency vue-router to v5 (#160) ([671e779](https://github.com/stacksjs/bun-queue/commit/671e779)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#160](https://github.com/stacksjs/bun-queue/issues/160), [#160](https://github.com/stacksjs/bun-queue/issues/160))
- release v0.0.1 ([f0a90ad](https://github.com/stacksjs/bun-queue/commit/f0a90ad)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([16f09fc](https://github.com/stacksjs/bun-queue/commit/16f09fc)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([5a9714f](https://github.com/stacksjs/bun-queue/commit/5a9714f)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([b7e5704](https://github.com/stacksjs/bun-queue/commit/b7e5704)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([4ea8161](https://github.com/stacksjs/bun-queue/commit/4ea8161)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([43f06ad](https://github.com/stacksjs/bun-queue/commit/43f06ad)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([aa39ed1](https://github.com/stacksjs/bun-queue/commit/aa39ed1)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([c7ee95d](https://github.com/stacksjs/bun-queue/commit/c7ee95d)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- **deps**: update all non-major dependencies (#52) ([c067652](https://github.com/stacksjs/bun-queue/commit/c067652)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#52](https://github.com/stacksjs/bun-queue/issues/52), [#52](https://github.com/stacksjs/bun-queue/issues/52))
- **deps**: update actions/cache action to v5 (#54) ([a8c90e6](https://github.com/stacksjs/bun-queue/commit/a8c90e6)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#54](https://github.com/stacksjs/bun-queue/issues/54), [#54](https://github.com/stacksjs/bun-queue/issues/54))
- wip ([576934b](https://github.com/stacksjs/bun-queue/commit/576934b)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([78ca4d2](https://github.com/stacksjs/bun-queue/commit/78ca4d2)) _(by Chris <chrisbreuer93@gmail.com>)_
- **deps**: update dependency better-dx to ^0.2.4 (#48) ([ef71ef0](https://github.com/stacksjs/bun-queue/commit/ef71ef0)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#48](https://github.com/stacksjs/bun-queue/issues/48), [#48](https://github.com/stacksjs/bun-queue/issues/48))
- **deps**: update all non-major dependencies (#45) ([20827e5](https://github.com/stacksjs/bun-queue/commit/20827e5)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#45](https://github.com/stacksjs/bun-queue/issues/45), [#45](https://github.com/stacksjs/bun-queue/issues/45))
- **deps**: update actions/checkout action to v6 (#47) ([3e33ee7](https://github.com/stacksjs/bun-queue/commit/3e33ee7)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#47](https://github.com/stacksjs/bun-queue/issues/47), [#47](https://github.com/stacksjs/bun-queue/issues/47))
- **deps**: update dependency @unocss/reset to ^66.5.7 (#43) ([f1cb263](https://github.com/stacksjs/bun-queue/commit/f1cb263)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#43](https://github.com/stacksjs/bun-queue/issues/43), [#43](https://github.com/stacksjs/bun-queue/issues/43))
- **deps**: update all non-major dependencies (#39) ([4cb63d4](https://github.com/stacksjs/bun-queue/commit/4cb63d4)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#39](https://github.com/stacksjs/bun-queue/issues/39), [#39](https://github.com/stacksjs/bun-queue/issues/39))
- wip ([43e4085](https://github.com/stacksjs/bun-queue/commit/43e4085)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([e705718](https://github.com/stacksjs/bun-queue/commit/e705718)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([5149131](https://github.com/stacksjs/bun-queue/commit/5149131)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([9bb6946](https://github.com/stacksjs/bun-queue/commit/9bb6946)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- **deps**: update dependency vite to v7 (#11) ([c59e0a5](https://github.com/stacksjs/bun-queue/commit/c59e0a5)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#11](https://github.com/stacksjs/bun-queue/issues/11), [#11](https://github.com/stacksjs/bun-queue/issues/11))
- **deps**: update actions/checkout action to v5 (#13) ([8ba17bf](https://github.com/stacksjs/bun-queue/commit/8ba17bf)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#13](https://github.com/stacksjs/bun-queue/issues/13), [#13](https://github.com/stacksjs/bun-queue/issues/13))
- **deps**: update all non-major dependencies (#7) ([227bd13](https://github.com/stacksjs/bun-queue/commit/227bd13)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#7](https://github.com/stacksjs/bun-queue/issues/7), [#7](https://github.com/stacksjs/bun-queue/issues/7))
- wip ([72b5318](https://github.com/stacksjs/bun-queue/commit/72b5318)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([0076af6](https://github.com/stacksjs/bun-queue/commit/0076af6)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([29b76eb](https://github.com/stacksjs/bun-queue/commit/29b76eb)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([d540271](https://github.com/stacksjs/bun-queue/commit/d540271)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([065aeb8](https://github.com/stacksjs/bun-queue/commit/065aeb8)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([5b41099](https://github.com/stacksjs/bun-queue/commit/5b41099)) _(by Chris <chrisbreuer93@gmail.com>)_
- update tools ([ae152b7](https://github.com/stacksjs/bun-queue/commit/ae152b7)) _(by Adelino Ngomacha <adelinob335@gmail.com>)_
- update tools ([520c4f3](https://github.com/stacksjs/bun-queue/commit/520c4f3)) _(by Adelino Ngomacha <adelinob335@gmail.com>)_
- **deps**: update all non-major dependencies (#3) ([e6c1351](https://github.com/stacksjs/bun-queue/commit/e6c1351)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#3](https://github.com/stacksjs/bun-queue/issues/3), [#3](https://github.com/stacksjs/bun-queue/issues/3))
- wip ([cc596ba](https://github.com/stacksjs/bun-queue/commit/cc596ba)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([8eb1ef1](https://github.com/stacksjs/bun-queue/commit/8eb1ef1)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([78f4766](https://github.com/stacksjs/bun-queue/commit/78f4766)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([5789ce9](https://github.com/stacksjs/bun-queue/commit/5789ce9)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([b83f35c](https://github.com/stacksjs/bun-queue/commit/b83f35c)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([fc5b287](https://github.com/stacksjs/bun-queue/commit/fc5b287)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([4fbdf26](https://github.com/stacksjs/bun-queue/commit/4fbdf26)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([64cf43d](https://github.com/stacksjs/bun-queue/commit/64cf43d)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([18c680e](https://github.com/stacksjs/bun-queue/commit/18c680e)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([71fddf7](https://github.com/stacksjs/bun-queue/commit/71fddf7)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([ab2cb74](https://github.com/stacksjs/bun-queue/commit/ab2cb74)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([82554ed](https://github.com/stacksjs/bun-queue/commit/82554ed)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([a948214](https://github.com/stacksjs/bun-queue/commit/a948214)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([090bbb9](https://github.com/stacksjs/bun-queue/commit/090bbb9)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([660c1a5](https://github.com/stacksjs/bun-queue/commit/660c1a5)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([1b4e662](https://github.com/stacksjs/bun-queue/commit/1b4e662)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([f995e02](https://github.com/stacksjs/bun-queue/commit/f995e02)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([eb19ddf](https://github.com/stacksjs/bun-queue/commit/eb19ddf)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([527b0b8](https://github.com/stacksjs/bun-queue/commit/527b0b8)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([850509a](https://github.com/stacksjs/bun-queue/commit/850509a)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([bef9330](https://github.com/stacksjs/bun-queue/commit/bef9330)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([fe8763d](https://github.com/stacksjs/bun-queue/commit/fe8763d)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([797f589](https://github.com/stacksjs/bun-queue/commit/797f589)) _(by Chris <chrisbreuer93@gmail.com>)_
- initial commit ([0667d7d](https://github.com/stacksjs/bun-queue/commit/0667d7d)) _(by Chris <chrisbreuer93@gmail.com>)_

### 📄 Miscellaneous

- Update release.yml ([f84baf9](https://github.com/stacksjs/bun-queue/commit/f84baf9)) _(by glennmichael123 <gtorregosa@gmail.com>)_

### Contributors

- _Adelino Ngomacha <adelinob335@gmail.com>_
- _Chris <chrisbreuer93@gmail.com>_
- _[renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot])_
- _glennmichael123 <gtorregosa@gmail.com>_

### 🧹 Chores

- wip ([12d8d97](https://github.com/stacksjs/bun-queue/commit/12d8d97)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([631b555](https://github.com/stacksjs/bun-queue/commit/631b555)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- **deps**: update all non-major dependencies (#734) ([c74e4b5](https://github.com/stacksjs/bun-queue/commit/c74e4b5)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#734](https://github.com/stacksjs/bun-queue/issues/734), [#734](https://github.com/stacksjs/bun-queue/issues/734))
- **deps**: update dependency vue-tsc to 3.2.4 (#659) ([5b6a430](https://github.com/stacksjs/bun-queue/commit/5b6a430)) _(by Chris <chrisbreuer93@gmail.com>)_ ([#659](https://github.com/stacksjs/bun-queue/issues/659), [#659](https://github.com/stacksjs/bun-queue/issues/659))
- **deps**: update dependency vue-router to 5.0.2 (#658) ([eb046d9](https://github.com/stacksjs/bun-queue/commit/eb046d9)) _(by Chris <chrisbreuer93@gmail.com>)_ ([#658](https://github.com/stacksjs/bun-queue/issues/658), [#658](https://github.com/stacksjs/bun-queue/issues/658))
- **deps**: update dependency @vitejs/plugin-vue to 6.0.4 (#657) ([b3ec970](https://github.com/stacksjs/bun-queue/commit/b3ec970)) _(by Chris <chrisbreuer93@gmail.com>)_ ([#657](https://github.com/stacksjs/bun-queue/issues/657), [#657](https://github.com/stacksjs/bun-queue/issues/657))
- **deps**: update dependency vue-router to v5 (#160) ([671e779](https://github.com/stacksjs/bun-queue/commit/671e779)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#160](https://github.com/stacksjs/bun-queue/issues/160), [#160](https://github.com/stacksjs/bun-queue/issues/160))
- release v0.0.1 ([f0a90ad](https://github.com/stacksjs/bun-queue/commit/f0a90ad)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([16f09fc](https://github.com/stacksjs/bun-queue/commit/16f09fc)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([5a9714f](https://github.com/stacksjs/bun-queue/commit/5a9714f)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([b7e5704](https://github.com/stacksjs/bun-queue/commit/b7e5704)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([4ea8161](https://github.com/stacksjs/bun-queue/commit/4ea8161)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([43f06ad](https://github.com/stacksjs/bun-queue/commit/43f06ad)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([aa39ed1](https://github.com/stacksjs/bun-queue/commit/aa39ed1)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([c7ee95d](https://github.com/stacksjs/bun-queue/commit/c7ee95d)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- **deps**: update all non-major dependencies (#52) ([c067652](https://github.com/stacksjs/bun-queue/commit/c067652)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#52](https://github.com/stacksjs/bun-queue/issues/52), [#52](https://github.com/stacksjs/bun-queue/issues/52))
- **deps**: update actions/cache action to v5 (#54) ([a8c90e6](https://github.com/stacksjs/bun-queue/commit/a8c90e6)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#54](https://github.com/stacksjs/bun-queue/issues/54), [#54](https://github.com/stacksjs/bun-queue/issues/54))
- wip ([576934b](https://github.com/stacksjs/bun-queue/commit/576934b)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([78ca4d2](https://github.com/stacksjs/bun-queue/commit/78ca4d2)) _(by Chris <chrisbreuer93@gmail.com>)_
- **deps**: update dependency better-dx to ^0.2.4 (#48) ([ef71ef0](https://github.com/stacksjs/bun-queue/commit/ef71ef0)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#48](https://github.com/stacksjs/bun-queue/issues/48), [#48](https://github.com/stacksjs/bun-queue/issues/48))
- **deps**: update all non-major dependencies (#45) ([20827e5](https://github.com/stacksjs/bun-queue/commit/20827e5)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#45](https://github.com/stacksjs/bun-queue/issues/45), [#45](https://github.com/stacksjs/bun-queue/issues/45))
- **deps**: update actions/checkout action to v6 (#47) ([3e33ee7](https://github.com/stacksjs/bun-queue/commit/3e33ee7)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#47](https://github.com/stacksjs/bun-queue/issues/47), [#47](https://github.com/stacksjs/bun-queue/issues/47))
- **deps**: update dependency @unocss/reset to ^66.5.7 (#43) ([f1cb263](https://github.com/stacksjs/bun-queue/commit/f1cb263)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#43](https://github.com/stacksjs/bun-queue/issues/43), [#43](https://github.com/stacksjs/bun-queue/issues/43))
- **deps**: update all non-major dependencies (#39) ([4cb63d4](https://github.com/stacksjs/bun-queue/commit/4cb63d4)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#39](https://github.com/stacksjs/bun-queue/issues/39), [#39](https://github.com/stacksjs/bun-queue/issues/39))
- wip ([43e4085](https://github.com/stacksjs/bun-queue/commit/43e4085)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([e705718](https://github.com/stacksjs/bun-queue/commit/e705718)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([5149131](https://github.com/stacksjs/bun-queue/commit/5149131)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([9bb6946](https://github.com/stacksjs/bun-queue/commit/9bb6946)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- **deps**: update dependency vite to v7 (#11) ([c59e0a5](https://github.com/stacksjs/bun-queue/commit/c59e0a5)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#11](https://github.com/stacksjs/bun-queue/issues/11), [#11](https://github.com/stacksjs/bun-queue/issues/11))
- **deps**: update actions/checkout action to v5 (#13) ([8ba17bf](https://github.com/stacksjs/bun-queue/commit/8ba17bf)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#13](https://github.com/stacksjs/bun-queue/issues/13), [#13](https://github.com/stacksjs/bun-queue/issues/13))
- **deps**: update all non-major dependencies (#7) ([227bd13](https://github.com/stacksjs/bun-queue/commit/227bd13)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#7](https://github.com/stacksjs/bun-queue/issues/7), [#7](https://github.com/stacksjs/bun-queue/issues/7))
- wip ([72b5318](https://github.com/stacksjs/bun-queue/commit/72b5318)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([0076af6](https://github.com/stacksjs/bun-queue/commit/0076af6)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([29b76eb](https://github.com/stacksjs/bun-queue/commit/29b76eb)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([d540271](https://github.com/stacksjs/bun-queue/commit/d540271)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([065aeb8](https://github.com/stacksjs/bun-queue/commit/065aeb8)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([5b41099](https://github.com/stacksjs/bun-queue/commit/5b41099)) _(by Chris <chrisbreuer93@gmail.com>)_
- update tools ([ae152b7](https://github.com/stacksjs/bun-queue/commit/ae152b7)) _(by Adelino Ngomacha <adelinob335@gmail.com>)_
- update tools ([520c4f3](https://github.com/stacksjs/bun-queue/commit/520c4f3)) _(by Adelino Ngomacha <adelinob335@gmail.com>)_
- **deps**: update all non-major dependencies (#3) ([e6c1351](https://github.com/stacksjs/bun-queue/commit/e6c1351)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#3](https://github.com/stacksjs/bun-queue/issues/3), [#3](https://github.com/stacksjs/bun-queue/issues/3))
- wip ([cc596ba](https://github.com/stacksjs/bun-queue/commit/cc596ba)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([8eb1ef1](https://github.com/stacksjs/bun-queue/commit/8eb1ef1)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([78f4766](https://github.com/stacksjs/bun-queue/commit/78f4766)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([5789ce9](https://github.com/stacksjs/bun-queue/commit/5789ce9)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([b83f35c](https://github.com/stacksjs/bun-queue/commit/b83f35c)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([fc5b287](https://github.com/stacksjs/bun-queue/commit/fc5b287)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([4fbdf26](https://github.com/stacksjs/bun-queue/commit/4fbdf26)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([64cf43d](https://github.com/stacksjs/bun-queue/commit/64cf43d)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([18c680e](https://github.com/stacksjs/bun-queue/commit/18c680e)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([71fddf7](https://github.com/stacksjs/bun-queue/commit/71fddf7)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([ab2cb74](https://github.com/stacksjs/bun-queue/commit/ab2cb74)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([82554ed](https://github.com/stacksjs/bun-queue/commit/82554ed)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([a948214](https://github.com/stacksjs/bun-queue/commit/a948214)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([090bbb9](https://github.com/stacksjs/bun-queue/commit/090bbb9)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([660c1a5](https://github.com/stacksjs/bun-queue/commit/660c1a5)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([1b4e662](https://github.com/stacksjs/bun-queue/commit/1b4e662)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([f995e02](https://github.com/stacksjs/bun-queue/commit/f995e02)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([eb19ddf](https://github.com/stacksjs/bun-queue/commit/eb19ddf)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([527b0b8](https://github.com/stacksjs/bun-queue/commit/527b0b8)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([850509a](https://github.com/stacksjs/bun-queue/commit/850509a)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([bef9330](https://github.com/stacksjs/bun-queue/commit/bef9330)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([fe8763d](https://github.com/stacksjs/bun-queue/commit/fe8763d)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([797f589](https://github.com/stacksjs/bun-queue/commit/797f589)) _(by Chris <chrisbreuer93@gmail.com>)_
- initial commit ([0667d7d](https://github.com/stacksjs/bun-queue/commit/0667d7d)) _(by Chris <chrisbreuer93@gmail.com>)_

### 📄 Miscellaneous

- Update release.yml ([f84baf9](https://github.com/stacksjs/bun-queue/commit/f84baf9)) _(by glennmichael123 <gtorregosa@gmail.com>)_

### Contributors

- _Adelino Ngomacha <adelinob335@gmail.com>_
- _Chris <chrisbreuer93@gmail.com>_
- _[renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot])_
- _glennmichael123 <gtorregosa@gmail.com>_

### 🧹 Chores

- wip ([16f09fc](https://github.com/stacksjs/bun-queue/commit/16f09fc)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([5a9714f](https://github.com/stacksjs/bun-queue/commit/5a9714f)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([b7e5704](https://github.com/stacksjs/bun-queue/commit/b7e5704)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([4ea8161](https://github.com/stacksjs/bun-queue/commit/4ea8161)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([43f06ad](https://github.com/stacksjs/bun-queue/commit/43f06ad)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([aa39ed1](https://github.com/stacksjs/bun-queue/commit/aa39ed1)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([c7ee95d](https://github.com/stacksjs/bun-queue/commit/c7ee95d)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- **deps**: update all non-major dependencies (#52) ([c067652](https://github.com/stacksjs/bun-queue/commit/c067652)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#52](https://github.com/stacksjs/bun-queue/issues/52), [#52](https://github.com/stacksjs/bun-queue/issues/52))
- **deps**: update actions/cache action to v5 (#54) ([a8c90e6](https://github.com/stacksjs/bun-queue/commit/a8c90e6)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#54](https://github.com/stacksjs/bun-queue/issues/54), [#54](https://github.com/stacksjs/bun-queue/issues/54))
- wip ([576934b](https://github.com/stacksjs/bun-queue/commit/576934b)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([78ca4d2](https://github.com/stacksjs/bun-queue/commit/78ca4d2)) _(by Chris <chrisbreuer93@gmail.com>)_
- **deps**: update dependency better-dx to ^0.2.4 (#48) ([ef71ef0](https://github.com/stacksjs/bun-queue/commit/ef71ef0)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#48](https://github.com/stacksjs/bun-queue/issues/48), [#48](https://github.com/stacksjs/bun-queue/issues/48))
- **deps**: update all non-major dependencies (#45) ([20827e5](https://github.com/stacksjs/bun-queue/commit/20827e5)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#45](https://github.com/stacksjs/bun-queue/issues/45), [#45](https://github.com/stacksjs/bun-queue/issues/45))
- **deps**: update actions/checkout action to v6 (#47) ([3e33ee7](https://github.com/stacksjs/bun-queue/commit/3e33ee7)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#47](https://github.com/stacksjs/bun-queue/issues/47), [#47](https://github.com/stacksjs/bun-queue/issues/47))
- **deps**: update dependency @unocss/reset to ^66.5.7 (#43) ([f1cb263](https://github.com/stacksjs/bun-queue/commit/f1cb263)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#43](https://github.com/stacksjs/bun-queue/issues/43), [#43](https://github.com/stacksjs/bun-queue/issues/43))
- **deps**: update all non-major dependencies (#39) ([4cb63d4](https://github.com/stacksjs/bun-queue/commit/4cb63d4)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#39](https://github.com/stacksjs/bun-queue/issues/39), [#39](https://github.com/stacksjs/bun-queue/issues/39))
- wip ([43e4085](https://github.com/stacksjs/bun-queue/commit/43e4085)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([e705718](https://github.com/stacksjs/bun-queue/commit/e705718)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([5149131](https://github.com/stacksjs/bun-queue/commit/5149131)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- wip ([9bb6946](https://github.com/stacksjs/bun-queue/commit/9bb6946)) _(by glennmichael123 <gtorregosa@gmail.com>)_
- **deps**: update dependency vite to v7 (#11) ([c59e0a5](https://github.com/stacksjs/bun-queue/commit/c59e0a5)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#11](https://github.com/stacksjs/bun-queue/issues/11), [#11](https://github.com/stacksjs/bun-queue/issues/11))
- **deps**: update actions/checkout action to v5 (#13) ([8ba17bf](https://github.com/stacksjs/bun-queue/commit/8ba17bf)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#13](https://github.com/stacksjs/bun-queue/issues/13), [#13](https://github.com/stacksjs/bun-queue/issues/13))
- **deps**: update all non-major dependencies (#7) ([227bd13](https://github.com/stacksjs/bun-queue/commit/227bd13)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#7](https://github.com/stacksjs/bun-queue/issues/7), [#7](https://github.com/stacksjs/bun-queue/issues/7))
- wip ([72b5318](https://github.com/stacksjs/bun-queue/commit/72b5318)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([0076af6](https://github.com/stacksjs/bun-queue/commit/0076af6)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([29b76eb](https://github.com/stacksjs/bun-queue/commit/29b76eb)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([d540271](https://github.com/stacksjs/bun-queue/commit/d540271)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([065aeb8](https://github.com/stacksjs/bun-queue/commit/065aeb8)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([5b41099](https://github.com/stacksjs/bun-queue/commit/5b41099)) _(by Chris <chrisbreuer93@gmail.com>)_
- update tools ([ae152b7](https://github.com/stacksjs/bun-queue/commit/ae152b7)) _(by Adelino Ngomacha <adelinob335@gmail.com>)_
- update tools ([520c4f3](https://github.com/stacksjs/bun-queue/commit/520c4f3)) _(by Adelino Ngomacha <adelinob335@gmail.com>)_
- **deps**: update all non-major dependencies (#3) ([e6c1351](https://github.com/stacksjs/bun-queue/commit/e6c1351)) _(by [renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot]))_ ([#3](https://github.com/stacksjs/bun-queue/issues/3), [#3](https://github.com/stacksjs/bun-queue/issues/3))
- wip ([cc596ba](https://github.com/stacksjs/bun-queue/commit/cc596ba)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([8eb1ef1](https://github.com/stacksjs/bun-queue/commit/8eb1ef1)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([78f4766](https://github.com/stacksjs/bun-queue/commit/78f4766)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([5789ce9](https://github.com/stacksjs/bun-queue/commit/5789ce9)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([b83f35c](https://github.com/stacksjs/bun-queue/commit/b83f35c)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([fc5b287](https://github.com/stacksjs/bun-queue/commit/fc5b287)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([4fbdf26](https://github.com/stacksjs/bun-queue/commit/4fbdf26)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([64cf43d](https://github.com/stacksjs/bun-queue/commit/64cf43d)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([18c680e](https://github.com/stacksjs/bun-queue/commit/18c680e)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([71fddf7](https://github.com/stacksjs/bun-queue/commit/71fddf7)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([ab2cb74](https://github.com/stacksjs/bun-queue/commit/ab2cb74)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([82554ed](https://github.com/stacksjs/bun-queue/commit/82554ed)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([a948214](https://github.com/stacksjs/bun-queue/commit/a948214)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([090bbb9](https://github.com/stacksjs/bun-queue/commit/090bbb9)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([660c1a5](https://github.com/stacksjs/bun-queue/commit/660c1a5)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([1b4e662](https://github.com/stacksjs/bun-queue/commit/1b4e662)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([f995e02](https://github.com/stacksjs/bun-queue/commit/f995e02)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([eb19ddf](https://github.com/stacksjs/bun-queue/commit/eb19ddf)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([527b0b8](https://github.com/stacksjs/bun-queue/commit/527b0b8)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([850509a](https://github.com/stacksjs/bun-queue/commit/850509a)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([bef9330](https://github.com/stacksjs/bun-queue/commit/bef9330)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([fe8763d](https://github.com/stacksjs/bun-queue/commit/fe8763d)) _(by Chris <chrisbreuer93@gmail.com>)_
- wip ([797f589](https://github.com/stacksjs/bun-queue/commit/797f589)) _(by Chris <chrisbreuer93@gmail.com>)_
- initial commit ([0667d7d](https://github.com/stacksjs/bun-queue/commit/0667d7d)) _(by Chris <chrisbreuer93@gmail.com>)_

### 📄 Miscellaneous

- Update release.yml ([f84baf9](https://github.com/stacksjs/bun-queue/commit/f84baf9)) _(by glennmichael123 <gtorregosa@gmail.com>)_

### Contributors

- _Adelino Ngomacha <adelinob335@gmail.com>_
- _Chris <chrisbreuer93@gmail.com>_
- _[renovate[bot] <29139614+renovate[bot]@users.noreply.github.com>](https://github.com/renovate[bot])_
- _glennmichael123 <gtorregosa@gmail.com>_

## v0.3.1...main

[compare changes](https://github.com/stacksjs/ts-starter/compare/v0.3.1...main)

### 🚀 Enhancements

- Add `bun-plugin-dts-auto` ([c0c487b](https://github.com/stacksjs/ts-starter/commit/c0c487b))

### ❤️ Contributors

- Chris <chrisbreuer93@gmail.com>

## v0.3.0...main

[compare changes](https://github.com/stacksjs/ts-starter/compare/v0.3.0...main)

### 🏡 Chore

- Fix isolatedDeclarations setting ([b87b6b1](https://github.com/stacksjs/ts-starter/commit/b87b6b1))
- Adjust urls ([0a40b72](https://github.com/stacksjs/ts-starter/commit/0a40b72))

### ❤️ Contributors

- Chris <chrisbreuer93@gmail.com>

## v0.2.1...main

[compare changes](https://github.com/stacksjs/ts-starter/compare/v0.2.1...main)

### 🚀 Enhancements

- Add `noFallthroughCasesInSwitch` ([b9cfa30](https://github.com/stacksjs/ts-starter/commit/b9cfa30))
- Add `verbatimModuleSyntax` ([c495d17](https://github.com/stacksjs/ts-starter/commit/c495d17))
- Several updates ([f703179](https://github.com/stacksjs/ts-starter/commit/f703179))

### 🩹 Fixes

- Properly use bun types ([7144221](https://github.com/stacksjs/ts-starter/commit/7144221))

### 🏡 Chore

- Adjust badge links ([432aff7](https://github.com/stacksjs/ts-starter/commit/432aff7))
- Add `runs-on` options ([9a5b97f](https://github.com/stacksjs/ts-starter/commit/9a5b97f))
- Cache node_modules ([ba2f6ce](https://github.com/stacksjs/ts-starter/commit/ba2f6ce))
- Use `ubuntu-latest` for now ([1add684](https://github.com/stacksjs/ts-starter/commit/1add684))
- Minor updates ([1007cff](https://github.com/stacksjs/ts-starter/commit/1007cff))
- Lint ([d531bdc](https://github.com/stacksjs/ts-starter/commit/d531bdc))
- Remove bunx usage ([e1a5575](https://github.com/stacksjs/ts-starter/commit/e1a5575))
- Pass bun flag ([960976f](https://github.com/stacksjs/ts-starter/commit/960976f))
- Use defaults ([157455b](https://github.com/stacksjs/ts-starter/commit/157455b))
- Run typecheck using bun flag ([f22f3b1](https://github.com/stacksjs/ts-starter/commit/f22f3b1))
- Test ([0b3c3a1](https://github.com/stacksjs/ts-starter/commit/0b3c3a1))
- Use modern js for commitlint ([4bd6978](https://github.com/stacksjs/ts-starter/commit/4bd6978))
- Update worklows readme ([f54aae9](https://github.com/stacksjs/ts-starter/commit/f54aae9))
- Adjust readme ([92d7ff1](https://github.com/stacksjs/ts-starter/commit/92d7ff1))
- More updates ([0225587](https://github.com/stacksjs/ts-starter/commit/0225587))
- Add .zed settings for biome ([1688024](https://github.com/stacksjs/ts-starter/commit/1688024))
- Extend via alias ([b108d30](https://github.com/stacksjs/ts-starter/commit/b108d30))
- Lint ([d961b2a](https://github.com/stacksjs/ts-starter/commit/d961b2a))
- Minor updates ([e66d44a](https://github.com/stacksjs/ts-starter/commit/e66d44a))

### ❤️ Contributors

- Chris <chrisbreuer93@gmail.com>

## v0.2.0...main

[compare changes](https://github.com/stacksjs/ts-starter/compare/v0.2.0...main)

### 🏡 Chore

- Remove unused action ([066f85a](https://github.com/stacksjs/ts-starter/commit/066f85a))
- Housekeeping ([fc4e24d](https://github.com/stacksjs/ts-starter/commit/fc4e24d))

### ❤️ Contributors

- Chris <chrisbreuer93@gmail.com>

## v0.1.1...main

[compare changes](https://github.com/stacksjs/ts-starter/compare/v0.1.1...main)

### 🏡 Chore

- Adjust eslint config name ([53c2aa6](https://github.com/stacksjs/ts-starter/commit/53c2aa6))
- Set type module ([22dde14](https://github.com/stacksjs/ts-starter/commit/22dde14))

### ❤️ Contributors

- Chris <chrisbreuer93@gmail.com>

## v0.1.0...main

[compare changes](https://github.com/stacksjs/ts-starter/compare/v0.1.0...main)

### 🏡 Chore

- Use correct cover image ([75bd3ae](https://github.com/stacksjs/ts-starter/commit/75bd3ae))

### ❤️ Contributors

- Chris <chrisbreuer93@gmail.com>

## v0.0.5...main

[compare changes](https://github.com/stacksjs/ts-starter/compare/v0.0.5...main)

### 🚀 Enhancements

- Add pkgx deps ([319c066](https://github.com/stacksjs/ts-starter/commit/319c066))
- Use flat eslint config ([cdb0093](https://github.com/stacksjs/ts-starter/commit/cdb0093))

### 🏡 Chore

- Fix badge ([bc3b000](https://github.com/stacksjs/ts-starter/commit/bc3b000))
- Minor updates ([78dc522](https://github.com/stacksjs/ts-starter/commit/78dc522))
- Housekeeping ([e1cba3b](https://github.com/stacksjs/ts-starter/commit/e1cba3b))
- Additional housekeeping ([f5dc625](https://github.com/stacksjs/ts-starter/commit/f5dc625))
- Add `.gitattributes` ([7080f8c](https://github.com/stacksjs/ts-starter/commit/7080f8c))
- Adjust deps ([cc71b42](https://github.com/stacksjs/ts-starter/commit/cc71b42))
- Adjust wording ([3bc54b3](https://github.com/stacksjs/ts-starter/commit/3bc54b3))
- Adjust readme cover ([e6acbb2](https://github.com/stacksjs/ts-starter/commit/e6acbb2))

### ❤️ Contributors

- Chris <chrisbreuer93@gmail.com>

## v0.0.5...main

[compare changes](https://github.com/stacksjs/ts-starter/compare/v0.0.5...main)

### 🚀 Enhancements

- Add pkgx deps ([319c066](https://github.com/stacksjs/ts-starter/commit/319c066))
- Use flat eslint config ([cdb0093](https://github.com/stacksjs/ts-starter/commit/cdb0093))

### 🏡 Chore

- Fix badge ([bc3b000](https://github.com/stacksjs/ts-starter/commit/bc3b000))
- Minor updates ([78dc522](https://github.com/stacksjs/ts-starter/commit/78dc522))
- Housekeeping ([e1cba3b](https://github.com/stacksjs/ts-starter/commit/e1cba3b))
- Additional housekeeping ([f5dc625](https://github.com/stacksjs/ts-starter/commit/f5dc625))
- Add `.gitattributes` ([7080f8c](https://github.com/stacksjs/ts-starter/commit/7080f8c))
- Adjust deps ([cc71b42](https://github.com/stacksjs/ts-starter/commit/cc71b42))
- Adjust wording ([3bc54b3](https://github.com/stacksjs/ts-starter/commit/3bc54b3))
- Adjust readme cover ([e6acbb2](https://github.com/stacksjs/ts-starter/commit/e6acbb2))

### ❤️ Contributors

- Chris <chrisbreuer93@gmail.com>
