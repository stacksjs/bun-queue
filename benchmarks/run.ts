/* eslint-disable no-console */
import type { BenchResult } from './enqueue.bench'
import process from 'node:process'
import { runCronBench } from './cron.bench'
import { runEnqueueBench } from './enqueue.bench'
import { runPriorityBench } from './priority.bench'
import { runRateLimiterBench } from './rate-limiter.bench'
import { runWorkerBench } from './worker.bench'

const jsonMode = process.argv.includes('--json')

const allResults: BenchResult[] = [
  ...(await runEnqueueBench()),
  ...(await runWorkerBench()),
  ...(await runPriorityBench()),
  ...(await runRateLimiterBench()),
  ...(await runCronBench()),
]

if (jsonMode) {
  console.log(JSON.stringify({
    runtime: `bun ${Bun.version}`,
    timestamp: new Date().toISOString(),
    results: allResults,
  }, null, 2))
}
else {
  console.log(`\nbun-queue benchmarks (Bun ${Bun.version})\n`)
  const header = `${'Benchmark'.padEnd(34)} ${'Driver'.padEnd(10)} ${'Ops'.padStart(7)} ${'Time (ms)'.padStart(11)} ${'Ops/sec'.padStart(12)} ${'Avg (µs)'.padStart(10)}`
  console.log(header)
  console.log('-'.repeat(header.length))
  for (const r of allResults) {
    console.log(
      `${r.name.padEnd(34)} ${r.driver.padEnd(10)} ${String(r.operations).padStart(7)} ${r.elapsedMs.toFixed(2).padStart(11)} ${r.opsPerSec.toLocaleString().padStart(12)} ${(r.avgUs !== undefined ? r.avgUs.toFixed(1) : '—').padStart(10)}`,
    )
  }
  console.log()
}
