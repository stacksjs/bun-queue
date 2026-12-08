import type { PriorityQueueOptions, QueueConfig } from '../packages/bun-queue/src'
import process from 'node:process'
import { MemoryStore, PriorityQueue, Queue } from '../packages/bun-queue/src'

export type BenchDriver = 'memory' | 'database' | 'redis'

export interface BenchOptions {
  drivers?: BenchDriver[]
  redisUrl?: string
}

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
  heapDeltaKb?: number
  rssDeltaKb?: number
}

export interface MemorySnapshot {
  heapUsed: number
  rss: number
}

export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))
  return sorted[idx]
}

export function snapshotMemory(runGc = false): MemorySnapshot {
  if (runGc && typeof Bun !== 'undefined' && typeof Bun.gc === 'function') {
    Bun.gc(true)
  }
  const usage = process.memoryUsage()
  return { heapUsed: usage.heapUsed, rss: usage.rss }
}

export function computeMemoryDelta(before: MemorySnapshot, after: MemorySnapshot): { heapDeltaKb: number, rssDeltaKb: number } {
  return {
    heapDeltaKb: Number(((after.heapUsed - before.heapUsed) / 1024).toFixed(1)),
    rssDeltaKb: Number(((after.rss - before.rss) / 1024).toFixed(1)),
  }
}

export function buildResult(
  name: string,
  driver: string,
  operations: number,
  elapsedMs: number,
  samplesUs?: number[],
  memBefore?: MemorySnapshot,
  memAfter?: MemorySnapshot,
): BenchResult {
  const result: BenchResult = {
    name,
    driver,
    operations,
    elapsedMs: Number(elapsedMs.toFixed(2)),
    opsPerSec: Math.round((operations / Math.max(elapsedMs, 0.001)) * 1000),
    avgUs: Number(((elapsedMs * 1000) / Math.max(operations, 1)).toFixed(1)),
  }

  if (samplesUs && samplesUs.length > 0) {
    const sorted = [...samplesUs].sort((a, b) => a - b)
    result.p50Us = Number(percentile(sorted, 50).toFixed(1))
    result.p95Us = Number(percentile(sorted, 95).toFixed(1))
    result.p99Us = Number(percentile(sorted, 99).toFixed(1))
  }

  if (memBefore && memAfter) {
    const delta = computeMemoryDelta(memBefore, memAfter)
    result.heapDeltaKb = delta.heapDeltaKb
    result.rssDeltaKb = delta.rssDeltaKb
  }

  return result
}

export function resolveBenchDrivers(options?: BenchOptions): BenchDriver[] {
  if (options?.drivers && options.drivers.length > 0) {
    return options.drivers
  }
  const drivers: BenchDriver[] = ['memory', 'database']
  if (options?.redisUrl) {
    drivers.push('redis')
  }
  return drivers
}

export function makeQueueConfig(driver: BenchDriver, redisUrl?: string): QueueConfig {
  const base: QueueConfig = {
    driver,
    logLevel: 'silent',
    stalledJobCheckInterval: 0,
    metrics: { enabled: false },
  }
  if (driver === 'memory') {
    base.memory = { store: new MemoryStore() }
  }
  else if (driver === 'database') {
    base.database = { path: ':memory:' }
  }
  else {
    base.redis = { url: redisUrl || process.env.REDIS_URL || 'redis://127.0.0.1:6379/0' }
  }
  return base
}

export function createBenchQueue<T = any>(prefix: string, driver: BenchDriver, redisUrl?: string): Queue<T> {
  const suffix = driver === 'redis' ? `${process.pid}-${crypto.randomUUID().slice(0, 6)}` : driver
  return new Queue<T>(`${prefix}-${suffix}`, makeQueueConfig(driver, redisUrl))
}

export function createBenchPriorityQueue<T = any>(
  prefix: string,
  priorityOptions: PriorityQueueOptions,
  driver: BenchDriver,
  redisUrl?: string,
): PriorityQueue<T> {
  const suffix = driver === 'redis' ? `${process.pid}-${crypto.randomUUID().slice(0, 6)}` : driver
  return new PriorityQueue<T>(`${prefix}-${suffix}`, priorityOptions, makeQueueConfig(driver, redisUrl))
}

export async function cleanupBenchQueue(
  q: { empty: () => Promise<void>, close: () => Promise<void> },
  driver: BenchDriver,
): Promise<void> {
  if (driver === 'redis') {
    await q.empty().catch(() => {})
  }
  await q.close()
}
