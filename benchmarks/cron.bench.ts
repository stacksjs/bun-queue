import type { BenchResult } from './helpers'
import { CronScheduler, MemoryStore, Queue } from '../packages/bun-queue/src'
import { buildResult, snapshotMemory } from './helpers'

export async function runCronBench(): Promise<BenchResult[]> {
  const count = 2000
  const warmup = 100
  const store = new MemoryStore()
  const q = new Queue('bench-cron', {
    driver: 'memory',
    memory: { store },
    logLevel: 'silent',
    stalledJobCheckInterval: 0,
    metrics: { enabled: false },
  })

  try {
    const scheduler = new CronScheduler(q)
    const expr = scheduler.parseCronExpression('*/15 9-17 * * MON-FRI')
    const baseDate = new Date('2026-06-15T10:00:00Z')

    for (let i = 0; i < warmup; i++) {
      scheduler.getNextExecutionTime(expr, baseDate, 'America/New_York')
    }

    const memBefore = snapshotMemory(true)
    const samples: number[] = []
    const start = performance.now()
    for (let i = 0; i < count; i++) {
      const t0 = performance.now()
      scheduler.getNextExecutionTime(expr, baseDate, 'America/New_York')
      samples.push((performance.now() - t0) * 1000)
    }
    const elapsedMs = performance.now() - start
    const memAfter = snapshotMemory(false)

    return [
      buildResult('cron.getNextExecutionTime(TZ)', 'cpu', count, elapsedMs, samples, memBefore, memAfter),
    ]
  }
  finally {
    await q.close()
  }
}

if (import.meta.main) {
  const res = await runCronBench()
  // eslint-disable-next-line no-console
  console.log(JSON.stringify(res, null, 2))
}
