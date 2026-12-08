import type { BenchResult } from './enqueue.bench'
import { MemoryStore, PriorityQueue } from '../packages/bun-queue/src'

export async function runPriorityBench(): Promise<BenchResult[]> {
  const count = 1000
  const store = new MemoryStore()
  const pq = new PriorityQueue<{ idx: number }>('bench-priority', { levels: 10 }, {
    driver: 'memory',
    memory: { store },
    logLevel: 'silent',
    stalledJobCheckInterval: 0,
    metrics: { enabled: false },
  })

  const enqueueStart = performance.now()
  for (let i = 0; i < count; i++) {
    await pq.add({ idx: i }, { priority: (i * 7) % 10 })
  }
  const enqueueMs = performance.now() - enqueueStart

  let processed = 0
  const drainStart = performance.now()
  await new Promise<void>((resolve) => {
    pq.process(4, async () => {
      processed++
      if (processed === count) resolve()
    })
  })
  const drainMs = performance.now() - drainStart
  await pq.close()

  return [
    {
      name: 'priority.enqueue',
      driver: 'memory',
      operations: count,
      elapsedMs: Number(enqueueMs.toFixed(2)),
      opsPerSec: Math.round((count / enqueueMs) * 1000),
    },
    {
      name: 'priority.process(concurrency=4)',
      driver: 'memory',
      operations: count,
      elapsedMs: Number(drainMs.toFixed(2)),
      opsPerSec: Math.round((count / drainMs) * 1000),
    },
  ]
}

if (import.meta.main) {
  const res = await runPriorityBench()
  // eslint-disable-next-line no-console
  console.log(JSON.stringify(res, null, 2))
}
