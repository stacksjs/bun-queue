import type { BenchResult } from './enqueue.bench'
import { MemoryStore, Queue } from '../packages/bun-queue/src'
import { RateLimiter } from '../packages/bun-queue/src/rate-limiter'

export async function runRateLimiterBench(): Promise<BenchResult[]> {
  const count = 2000
  const store = new MemoryStore()
  const q = new Queue('bench-rl', {
    driver: 'memory',
    memory: { store },
    logLevel: 'silent',
    stalledJobCheckInterval: 0,
    metrics: { enabled: false },
  })

  const limiter = new RateLimiter(q, { max: 10_000, duration: 60_000 })
  const start = performance.now()
  for (let i = 0; i < count; i++) {
    await limiter.check(`tenant-${i % 20}`)
  }
  const elapsedMs = performance.now() - start
  await q.close()

  return [
    {
      name: 'rateLimiter.check',
      driver: 'memory',
      operations: count,
      elapsedMs: Number(elapsedMs.toFixed(2)),
      opsPerSec: Math.round((count / elapsedMs) * 1000),
      avgUs: Number(((elapsedMs * 1000) / count).toFixed(1)),
    },
  ]
}

if (import.meta.main) {
  const res = await runRateLimiterBench()
  // eslint-disable-next-line no-console
  console.log(JSON.stringify(res, null, 2))
}
