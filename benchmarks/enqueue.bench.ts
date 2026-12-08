import { MemoryStore, Queue } from '../packages/bun-queue/src'

export interface BenchResult {
  name: string
  driver: string
  operations: number
  elapsedMs: number
  opsPerSec: number
  avgUs?: number
  p50Us?: number
  p95Us?: number
  p99Us?: number
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))
  return sorted[idx]
}

export async function runEnqueueBench(): Promise<BenchResult[]> {
  const results: BenchResult[] = []

  // 1. Single-job enqueue (memory)
  {
    const count = 2000
    const store = new MemoryStore()
    const q = new Queue('bench-enqueue-mem', {
      driver: 'memory',
      memory: { store },
      logLevel: 'silent',
      stalledJobCheckInterval: 0,
      metrics: { enabled: false },
    })
    const samples: number[] = []
    const start = performance.now()
    for (let i = 0; i < count; i++) {
      const t0 = performance.now()
      await q.add({ idx: i, payload: 'hello-world' })
      samples.push((performance.now() - t0) * 1000)
    }
    const elapsedMs = performance.now() - start
    await q.close()
    samples.sort((a, b) => a - b)
    results.push({
      name: 'enqueue.single',
      driver: 'memory',
      operations: count,
      elapsedMs: Number(elapsedMs.toFixed(2)),
      opsPerSec: Math.round((count / elapsedMs) * 1000),
      avgUs: Number(((elapsedMs * 1000) / count).toFixed(1)),
      p50Us: Number(percentile(samples, 50).toFixed(1)),
      p95Us: Number(percentile(samples, 95).toFixed(1)),
      p99Us: Number(percentile(samples, 99).toFixed(1)),
    })
  }

  // 2. Bulk enqueue via addBulk (memory)
  {
    const count = 5000
    const store = new MemoryStore()
    const q = new Queue('bench-bulk-mem', {
      driver: 'memory',
      memory: { store },
      logLevel: 'silent',
      stalledJobCheckInterval: 0,
      metrics: { enabled: false },
    })
    const items = Array.from({ length: count }, (_, idx) => ({ data: { idx, payload: 'bulk' } }))
    const start = performance.now()
    await q.addBulk(items)
    const elapsedMs = performance.now() - start
    await q.close()
    results.push({
      name: 'enqueue.addBulk',
      driver: 'memory',
      operations: count,
      elapsedMs: Number(elapsedMs.toFixed(2)),
      opsPerSec: Math.round((count / elapsedMs) * 1000),
      avgUs: Number(((elapsedMs * 1000) / count).toFixed(1)),
    })
  }

  // 3. Single-job enqueue (SQLite database :memory:)
  {
    const count = 1000
    const q = new Queue('bench-enqueue-db', {
      driver: 'database',
      database: { path: ':memory:' },
      logLevel: 'silent',
      stalledJobCheckInterval: 0,
      metrics: { enabled: false },
    })
    const start = performance.now()
    for (let i = 0; i < count; i++) {
      await q.add({ idx: i, payload: 'sqlite' })
    }
    const elapsedMs = performance.now() - start
    await q.close()
    results.push({
      name: 'enqueue.single',
      driver: 'database',
      operations: count,
      elapsedMs: Number(elapsedMs.toFixed(2)),
      opsPerSec: Math.round((count / elapsedMs) * 1000),
      avgUs: Number(((elapsedMs * 1000) / count).toFixed(1)),
    })
  }

  return results
}

if (import.meta.main) {
  const res = await runEnqueueBench()
  // eslint-disable-next-line no-console
  console.log(JSON.stringify(res, null, 2))
}
