/* eslint-disable no-console */
import type { BenchDriver, BenchOptions, BenchResult } from './helpers'
import process from 'node:process'
import { runCronBench } from './cron.bench'
import { runEnqueueBench } from './enqueue.bench'
import { runPriorityBench } from './priority.bench'
import { runRateLimiterBench } from './rate-limiter.bench'
import { runWorkerBench } from './worker.bench'

function getArgValue(flag: string): string | undefined {
  const args = process.argv.slice(2)
  const idx = args.indexOf(flag)
  if (idx >= 0 && idx + 1 < args.length && !args[idx + 1].startsWith('--')) {
    return args[idx + 1]
  }
  const prefixed = args.find(a => a.startsWith(`${flag}=`))
  return prefixed ? prefixed.slice(flag.length + 1) : undefined
}

const jsonMode = process.argv.includes('--json')
const redisArg = getArgValue('--redis') || process.env.REDIS_URL
const driverArg = getArgValue('--driver')

let drivers: BenchDriver[]
if (driverArg === 'all') {
  drivers = redisArg ? ['memory', 'database', 'redis'] : ['memory', 'database']
}
else if (driverArg) {
  const allowed = new Set<string>(['memory', 'database', 'redis'])
  const parsed = driverArg.split(',').map(s => s.trim()).filter(s => allowed.has(s)) as BenchDriver[]
  drivers = parsed.length > 0 ? parsed : ['memory', 'database']
}
else {
  drivers = ['memory', 'database']
  if (getArgValue('--redis')) {
    drivers.push('redis')
  }
}

const options: BenchOptions = {
  drivers,
  redisUrl: redisArg,
}

const allResults: BenchResult[] = [
  ...(await runEnqueueBench(options)),
  ...(await runWorkerBench(options)),
  ...(await runPriorityBench(options)),
  ...(await runRateLimiterBench(options)),
  ...(await runCronBench()),
]

if (jsonMode) {
  console.log(JSON.stringify({
    runtime: `bun ${Bun.version}`,
    drivers,
    timestamp: new Date().toISOString(),
    results: allResults,
  }, null, 2))
}
else {
  console.log(`\nbun-queue benchmarks (Bun ${Bun.version}, drivers: ${drivers.join(', ')})\n`)
  const header = [
    'Benchmark'.padEnd(32),
    'Driver'.padEnd(9),
    'Ops'.padStart(6),
    'Time(ms)'.padStart(9),
    'Ops/sec'.padStart(10),
    'p50(µs)'.padStart(9),
    'p95(µs)'.padStart(9),
    'p99(µs)'.padStart(9),
    'HeapΔ(KB)'.padStart(10),
  ].join(' ')
  console.log(header)
  console.log('-'.repeat(header.length))
  for (const r of allResults) {
    const fmt = (n?: number): string => (n !== undefined ? n.toFixed(1) : '—')
    const row = [
      r.name.padEnd(32),
      r.driver.padEnd(9),
      String(r.operations).padStart(6),
      r.elapsedMs.toFixed(2).padStart(9),
      r.opsPerSec.toLocaleString().padStart(10),
      fmt(r.p50Us).padStart(9),
      fmt(r.p95Us).padStart(9),
      fmt(r.p99Us).padStart(9),
      fmt(r.heapDeltaKb).padStart(10),
    ].join(' ')
    console.log(row)
  }
  console.log()
}
