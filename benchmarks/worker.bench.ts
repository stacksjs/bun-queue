import type { BenchOptions, BenchResult } from './helpers'
import {
  buildResult,
  cleanupBenchQueue,
  createBenchQueue,
  resolveBenchDrivers,
  snapshotMemory,
} from './helpers'

export async function runWorkerBench(options?: BenchOptions): Promise<BenchResult[]> {
  const results: BenchResult[] = []
  const drivers = resolveBenchDrivers(options)

  for (const driver of drivers) {
    const concurrencies = driver === 'memory' ? [1, 8] : [4]
    const count = driver === 'memory' ? 1000 : driver === 'database' ? 300 : 200

    for (const concurrency of concurrencies) {
      // Warmup pass on a separate queue so measuring only times pure drain throughput
      {
        const warmupCount = Math.min(20, count)
        const warmupQ = createBenchQueue<{ idx: number }>(`bench-worker-warm-c${concurrency}`, driver, options?.redisUrl)
        try {
          await warmupQ.addBulk(Array.from({ length: warmupCount }, (_, idx) => ({ data: { idx } })))
          let warmed = 0
          await new Promise<void>((resolve) => {
            warmupQ.process(concurrency, async () => {
              warmed++
              if (warmed === warmupCount) resolve()
            })
          })
        }
        finally {
          await cleanupBenchQueue(warmupQ, driver)
        }
      }

      const q = createBenchQueue<{ idx: number }>(`bench-worker-c${concurrency}`, driver, options?.redisUrl)
      try {
        await q.addBulk(Array.from({ length: count }, (_, idx) => ({ data: { idx } })))

        let measured = 0
        const jobSamples: number[] = []
        let lastTick = performance.now()
        const memBefore = snapshotMemory(true)
        const start = performance.now()
        await new Promise<void>((resolve) => {
          q.process(concurrency, async () => {
            const now = performance.now()
            jobSamples.push((now - lastTick) * 1000)
            lastTick = now
            measured++
            if (measured === count) resolve()
          })
        })
        const elapsedMs = performance.now() - start
        const memAfter = snapshotMemory(false)

        results.push(buildResult(
          `worker.process(c=${concurrency})`,
          driver,
          count,
          elapsedMs,
          jobSamples,
          memBefore,
          memAfter,
        ))
      }
      finally {
        await cleanupBenchQueue(q, driver)
      }
    }
  }

  return results
}

if (import.meta.main) {
  const res = await runWorkerBench()
  // eslint-disable-next-line no-console
  console.log(JSON.stringify(res, null, 2))
}
