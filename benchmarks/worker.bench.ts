import type { BenchResult } from './enqueue.bench'
import { MemoryStore, Queue } from '../packages/bun-queue/src'

export async function runWorkerBench(): Promise<BenchResult[]> {
  const results: BenchResult[] = []

  for (const concurrency of [1, 8]) {
    const count = 1000
    const store = new MemoryStore()
    const q = new Queue<{ idx: number }>(`bench-worker-c${concurrency}`, {
      driver: 'memory',
      memory: { store },
      logLevel: 'silent',
      stalledJobCheckInterval: 0,
      metrics: { enabled: false },
    })

    await q.addBulk(Array.from({ length: count }, (_, idx) => ({ data: { idx } })))

    let processed = 0
    const start = performance.now()
    await new Promise<void>((resolve) => {
      q.process(concurrency, async () => {
        processed++
        if (processed === count) resolve()
      })
    })
    const elapsedMs = performance.now() - start
    await q.close()

    results.push({
      name: `worker.process(concurrency=${concurrency})`,
      driver: 'memory',
      operations: count,
      elapsedMs: Number(elapsedMs.toFixed(2)),
      opsPerSec: Math.round((count / elapsedMs) * 1000),
      avgUs: Number(((elapsedMs * 1000) / count).toFixed(1)),
    })
  }

  return results
}

if (import.meta.main) {
  const res = await runWorkerBench()
  // eslint-disable-next-line no-console
  console.log(JSON.stringify(res, null, 2))
}
