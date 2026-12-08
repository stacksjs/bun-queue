import type { BenchResult } from './enqueue.bench'
import { CronScheduler, MemoryStore, Queue } from '../packages/bun-queue/src'

export async function runCronBench(): Promise<BenchResult[]> {
  const count = 2000
  const store = new MemoryStore()
  const q = new Queue('bench-cron', {
    driver: 'memory',
    memory: { store },
    logLevel: 'silent',
    stalledJobCheckInterval: 0,
    metrics: { enabled: false },
  })

  const scheduler = new CronScheduler(q)
  const expr = scheduler.parseCronExpression('*/15 9-17 * * MON-FRI')
  const baseDate = new Date('2026-06-15T10:00:00Z')

  const start = performance.now()
  for (let i = 0; i < count; i++) {
    scheduler.getNextExecutionTime(expr, baseDate, 'America/New_York')
  }
  const elapsedMs = performance.now() - start
  await q.close()

  return [
    {
      name: 'cron.getNextExecutionTime(TZ)',
      driver: 'cpu',
      operations: count,
      elapsedMs: Number(elapsedMs.toFixed(2)),
      opsPerSec: Math.round((count / elapsedMs) * 1000),
      avgUs: Number(((elapsedMs * 1000) / count).toFixed(1)),
    },
  ]
}

if (import.meta.main) {
  const res = await runCronBench()
  // eslint-disable-next-line no-console
  console.log(JSON.stringify(res, null, 2))
}
