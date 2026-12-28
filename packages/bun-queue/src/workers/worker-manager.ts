import type { QueueManager } from '../queue-manager'
import type { QueueManagerConfig } from '../types'
import type { WorkerOptions, WorkerStats } from './queue-worker'
import { createLogger } from '../logger'
import { createWorkerManager } from '../queue-manager'
import { toError } from '../utils'
import { QueueWorker } from './queue-worker'

let workerCounter = 0

export class WorkerManager {
  private readonly workers = new Map<string, { worker: QueueWorker, options: WorkerOptions, finished: Promise<void> }>()
  private readonly monitorTimers = new Set<ReturnType<typeof setInterval>>()
  private readonly config?: QueueManagerConfig
  /** Shared by all workers. */
  private manager?: QueueManager
  private readonly logger = createLogger('worker-manager')

  constructor(configOrManager?: QueueManagerConfig | QueueManager) {
    if (configOrManager && 'connection' in configOrManager && typeof configOrManager.connection === 'function') {
      this.manager = configOrManager as QueueManager
    }
    else {
      this.config = configOrManager as QueueManagerConfig | undefined
    }
  }

  /**
   * Start a named worker in the background and automatically remove it from
   * the active registry whenever its `work()` loop exits.
   */
  async startWorker(name: string, options: WorkerOptions = {}): Promise<QueueWorker> {
    if (this.workers.has(name)) {
      throw new Error(`Worker "${name}" is already running`)
    }

    if (this.config) this.manager ??= createWorkerManager(this.config)
    const worker = new QueueWorker(this.manager, { ...options, name })

    const finished = worker.work().catch((error) => {
      this.logger.error(`Worker "${name}" encountered error: ${toError(error).message}`)
    }).finally(async () => {
      await worker.close()
      const entry = this.workers.get(name)
      if (entry?.worker === worker) {
        this.workers.delete(name)
      }
    })
    this.workers.set(name, { worker, options, finished })

    return worker
  }

  async stopWorker(name: string, options: { wait?: boolean, timeout?: number } = {}): Promise<boolean> {
    const entry = this.workers.get(name)
    if (!entry) return false

    // Do NOT close FailedJobManager until work() finishes draining (work().finally closes it safely)
    await entry.worker.stop(0, { wait: options.wait, timeout: options.timeout, close: Boolean(options.wait) })
    this.workers.delete(name)
    return true
  }

  async stopAllWorkers(options: { wait?: boolean, timeout?: number } = {}): Promise<void> {
    for (const timer of this.monitorTimers) {
      clearInterval(timer)
    }
    this.monitorTimers.clear()

    const entries = Array.from(this.workers.values())
    this.workers.clear()
    await Promise.allSettled(
      entries.map(e => e.worker.stop(0, { wait: options.wait, timeout: options.timeout, close: Boolean(options.wait) })),
    )

    // Connections made for the workers of this manager are done with after the last job
    if (this.config && this.manager) {
      const manager = this.manager
      const closed = Promise.allSettled(entries.map(e => e.finished)).then(async () => {
        if (this.workers.size === 0) await manager.close()
      })
      if (options.wait && options.timeout === undefined) await closed
    }
  }

  async restartWorker(name: string): Promise<QueueWorker | null> {
    const entry = this.workers.get(name)
    if (!entry) return null

    const savedOptions = { ...entry.options }
    await entry.worker.stop(0, { wait: true, close: true })
    this.workers.delete(name)

    return this.startWorker(name, savedOptions)
  }

  pauseWorker(name: string): boolean {
    const entry = this.workers.get(name)
    if (!entry) return false
    entry.worker.pause()
    return true
  }

  resumeWorker(name: string): boolean {
    const entry = this.workers.get(name)
    if (!entry) return false
    entry.worker.resume()
    return true
  }

  async restartAllWorkers(): Promise<void> {
    const names = Array.from(this.workers.keys())
    await Promise.all(names.map(name => this.restartWorker(name)))
  }

  getWorker(name: string): QueueWorker | undefined {
    return this.workers.get(name)?.worker
  }

  getWorkerNames(): string[] {
    return Array.from(this.workers.keys())
  }

  getWorkerStats(): Record<string, WorkerStats> {
    const stats: Record<string, WorkerStats> = {}
    for (const [name, entry] of this.workers) {
      stats[name] = entry.worker.getStats()
    }
    return stats
  }

  isWorkerRunning(name: string): boolean {
    const entry = this.workers.get(name)
    return entry ? entry.worker.getStats().isRunning : false
  }

  getRunningWorkersCount(): number {
    let count = 0
    for (const entry of this.workers.values()) {
      if (entry.worker.getStats().isRunning) count += 1
    }
    return count
  }

  async work(options: WorkerOptions & { name?: string } = {}): Promise<QueueWorker> {
    const name = options.name || `worker_${Date.now()}_${++workerCounter}`
    return this.startWorker(name, options)
  }

  async restart(): Promise<void> {
    this.logger.info('Restarting all queue workers...')
    await this.restartAllWorkers()
  }

  async terminate(timeout = 15_000): Promise<void> {
    this.logger.info('Terminating all queue workers...')
    await this.stopAllWorkers({ wait: true, timeout })
  }

  /**
   * Periodically report worker stats. Returns a stop function and is also
   * cleaned up automatically on `stopAllWorkers()` / `terminate()`.
   */
  monitor(intervalMs = 30000, onReport?: (stats: Record<string, WorkerStats>) => void): () => void {
    const timer = setInterval(() => {
      const stats = this.getWorkerStats()
      if (onReport) {
        onReport(stats)
      }
      else {
        for (const [name, s] of Object.entries(stats)) {
          this.logger.info(
            `Worker ${name}: ${s.jobsProcessed} processed, ${s.jobsFailed} failed, ${s.memoryUsage}MB, uptime ${s.uptime}s`,
          )
        }
      }
    }, Math.max(100, intervalMs))

    if (typeof timer.unref === 'function') {
      timer.unref()
    }
    this.monitorTimers.add(timer)

    return () => {
      clearInterval(timer)
      this.monitorTimers.delete(timer)
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.stopAllWorkers({ wait: true })
  }
}
