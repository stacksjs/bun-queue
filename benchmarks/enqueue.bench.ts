import type { BenchOptions, BenchResult } from './helpers'
import {
  buildResult,
  cleanupBenchQueue,
  createBenchQueue,
  resolveBenchDrivers,
  snapshotMemory,
} from './helpers'

export type { BenchResult } from './helpers'

export async function runEnqueueBench(options?: BenchOptions): Promise<BenchResult[]> {
  const results: BenchResult[] = []
  const drivers = resolveBenchDrivers(options)

  for (const driver of drivers) {
    // 1. Single-job enqueue
    {
      const count = driver === 'memory' ? 2000 : driver === 'database' ? 1000 : 500
      const warmup = Math.min(50, Math.floor(count / 10))
      const q = createBenchQueue('bench-enqueue', driver, options?.redisUrl)
      try {
        for (let i = 0; i < warmup; i++) {
          await q.add({ idx: i, payload: 'warmup' })
        }
        await q.empty()

        const memBefore = snapshotMemory(true)
        const samples: number[] = []
        const start = performance.now()
        for (let i = 0; i < count; i++) {
          const t0 = performance.now()
          await q.add({ idx: i, payload: 'hello-world' })
          samples.push((performance.now() - t0) * 1000)
        }
        const elapsedMs = performance.now() - start
        const memAfter = snapshotMemory(false)

        results.push(buildResult('enqueue.single', driver, count, elapsedMs, samples, memBefore, memAfter))
      }
      finally {
        await cleanupBenchQueue(q, driver)
      }
    }

    // 2. Bulk enqueue via addBulk
    {
      const batchSize = driver === 'memory' ? 500 : driver === 'database' ? 250 : 100
      const batches = 10
      const total = batchSize * batches
      const q = createBenchQueue('bench-bulk', driver, options?.redisUrl)
      try {
        // Warmup batch
        await q.addBulk(Array.from({ length: Math.min(50, batchSize) }, (_, idx) => ({ data: { idx, payload: 'warmup' } })))
        await q.empty()

        const memBefore = snapshotMemory(true)
        const batchSamples: number[] = []
        const start = performance.now()
        for (let b = 0; b < batches; b++) {
          const items = Array.from({ length: batchSize }, (_, idx) => ({ data: { idx: b * batchSize + idx, payload: 'bulk' } }))
          const t0 = performance.now()
          await q.addBulk(items)
          const perOpUs = ((performance.now() - t0) * 1000) / batchSize
          batchSamples.push(perOpUs)
        }
        const elapsedMs = performance.now() - start
        const memAfter = snapshotMemory(false)

        results.push(buildResult('enqueue.addBulk', driver, total, elapsedMs, batchSamples, memBefore, memAfter))
      }
      finally {
        await cleanupBenchQueue(q, driver)
      }
    }
  }

  return results
}

if (import.meta.main) {
  const res = await runEnqueueBench()
  // eslint-disable-next-line no-console
  console.log(JSON.stringify(res, null, 2))
}
