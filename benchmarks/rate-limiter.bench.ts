import type { BenchOptions, BenchResult } from './helpers'
import { RateLimiter } from '../packages/bun-queue/src/rate-limiter'
import {
  buildResult,
  cleanupBenchQueue,
  createBenchQueue,
  resolveBenchDrivers,
  snapshotMemory,
} from './helpers'

export async function runRateLimiterBench(options?: BenchOptions): Promise<BenchResult[]> {
  const results: BenchResult[] = []
  const drivers = resolveBenchDrivers(options)

  for (const driver of drivers) {
    const count = driver === 'memory' ? 2000 : driver === 'database' ? 600 : 300
    const warmup = Math.min(50, Math.floor(count / 10))
    const q = createBenchQueue('bench-rl', driver, options?.redisUrl)
    try {
      const limiter = new RateLimiter(q, { max: 100_000, duration: 60_000 })
      for (let i = 0; i < warmup; i++) {
        await limiter.check(`warmup-${i % 5}`)
      }

      const memBefore = snapshotMemory(true)
      const samples: number[] = []
      const start = performance.now()
      for (let i = 0; i < count; i++) {
        const t0 = performance.now()
        await limiter.check(`tenant-${i % 20}`)
        samples.push((performance.now() - t0) * 1000)
      }
      const elapsedMs = performance.now() - start
      const memAfter = snapshotMemory(false)

      results.push(buildResult('rateLimiter.check', driver, count, elapsedMs, samples, memBefore, memAfter))
    }
    finally {
      await cleanupBenchQueue(q, driver)
    }
  }

  return results
}

if (import.meta.main) {
  const res = await runRateLimiterBench()
  // eslint-disable-next-line no-console
  console.log(JSON.stringify(res, null, 2))
}
