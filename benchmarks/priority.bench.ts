import type { BenchOptions, BenchResult } from './helpers'
import {
  buildResult,
  cleanupBenchQueue,
  createBenchPriorityQueue,
  resolveBenchDrivers,
  snapshotMemory,
} from './helpers'

export async function runPriorityBench(options?: BenchOptions): Promise<BenchResult[]> {
  const results: BenchResult[] = []
  const drivers = resolveBenchDrivers(options)

  for (const driver of drivers) {
    const count = driver === 'memory' ? 1000 : driver === 'database' ? 400 : 250
    const warmup = Math.min(25, Math.floor(count / 10))
    const pq = createBenchPriorityQueue<{ idx: number }>('bench-priority', { levels: 10 }, driver, options?.redisUrl)
    try {
      // Warmup
      for (let i = 0; i < warmup; i++) {
        await pq.add({ idx: i }, { priority: i % 10 })
      }
      await pq.empty()

      const memBeforeEnq = snapshotMemory(true)
      const enqueueSamples: number[] = []
      const enqueueStart = performance.now()
      for (let i = 0; i < count; i++) {
        const t0 = performance.now()
        await pq.add({ idx: i }, { priority: (i * 7) % 10 })
        enqueueSamples.push((performance.now() - t0) * 1000)
      }
      const enqueueMs = performance.now() - enqueueStart
      const memAfterEnq = snapshotMemory(false)

      let processed = 0
      const memBeforeDrain = snapshotMemory(false)
      const drainStart = performance.now()
      await new Promise<void>((resolve) => {
        pq.process(4, async () => {
          processed++
          if (processed === count) resolve()
        })
      })
      const drainMs = performance.now() - drainStart
      const memAfterDrain = snapshotMemory(false)

      results.push(
        buildResult('priority.enqueue', driver, count, enqueueMs, enqueueSamples, memBeforeEnq, memAfterEnq),
        buildResult('priority.process(c=4)', driver, count, drainMs, undefined, memBeforeDrain, memAfterDrain),
      )
    }
    finally {
      await cleanupBenchQueue(pq, driver)
    }
  }

  return results
}

if (import.meta.main) {
  const res = await runPriorityBench()
  // eslint-disable-next-line no-console
  console.log(JSON.stringify(res, null, 2))
}
