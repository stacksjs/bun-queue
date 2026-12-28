import type { Job } from './job'
import type { QueueManager } from './queue-manager'
import type { JobDependency, JobOptions, QueueConfig } from './types'
import { Queue } from './queue'

export interface FlowJobNode<T = any> {
  /** Logical job name or identifier (stored in options/data if needed). */
  name?: string
  /** Target queue name for this node. */
  queueName: string
  /** Job payload data. */
  data: T
  /** Optional JobOptions for this node (children IDs are appended to `dependsOn`). */
  opts?: JobOptions
  /** Child job nodes that must complete before this parent job runs. */
  children?: FlowJobNode<any>[]
}

export interface FlowJobResult<T = any> {
  job: Job<T>
  children?: FlowJobResult<any>[]
}

export interface FlowProducerOptions {
  /** Optional QueueManager used to resolve queues by name. */
  queueManager?: QueueManager
  /** Optional connection name when using `queueManager`. */
  connection?: string
  /** Pre-created Queue instances keyed by queue name. */
  queues?: Map<string, Queue<any>> | Record<string, Queue<any>>
  /** Default QueueConfig when FlowProducer creates queues on demand. */
  queueConfig?: QueueConfig
}

/**
 * BullMQ-inspired parent-child DAG flow producer built on `bun-queue` dependencies.
 * Enqueues leaf children first and links each parent via `dependsOn`, propagating
 * optional W3C `traceparent`/`tracestate` headers automatically down the tree. Parents and
 * children may be in different queues, as long as those are on the same server.
 */
export class FlowProducer {
  private readonly queueManager?: QueueManager
  private readonly connection?: string
  private readonly externalQueues = new Map<string, Queue<any>>()
  private readonly ownedQueues = new Map<string, Queue<any>>()
  private readonly queueConfig?: QueueConfig

  constructor(options: FlowProducerOptions = {}) {
    this.queueManager = options.queueManager
    this.connection = options.connection
    this.queueConfig = options.queueConfig

    if (options.queues instanceof Map) {
      for (const [name, queue] of options.queues) {
        this.externalQueues.set(name, queue)
      }
    }
    else if (options.queues) {
      for (const [name, queue] of Object.entries(options.queues)) {
        this.externalQueues.set(name, queue)
      }
    }
  }

  private getQueue(queueName: string): Queue<any> {
    const ext = this.externalQueues.get(queueName)
    if (ext) return ext

    if (this.queueManager) {
      return this.queueManager.connection(this.connection).queue(queueName)
    }

    const owned = this.ownedQueues.get(queueName)
    if (owned && !owned.isClosed()) return owned

    const created = new Queue(queueName, this.queueConfig)
    this.ownedQueues.set(queueName, created)
    return created
  }

  /** The queue whose keys start with `keyPrefix`, known from or next to the queue of a job in the flow. */
  private findQueue(keyPrefix: string, related: Queue<any>): Queue<any> {
    if (related.keyPrefix === keyPrefix) return related
    for (const queue of [...this.externalQueues.values(), ...this.ownedQueues.values()]) {
      if (queue.keyPrefix === keyPrefix) return queue
    }
    return this.getQueue(keyPrefix.slice(related.prefix.length + 1).replace(/^\{(.*)\}$/, '$1'))
  }

  /**
   * Add a tree of jobs from the bottom up, so that a job exists before the jobs that wait for it.
   */
  async add<T = any>(flow: FlowJobNode<T>): Promise<FlowJobResult<T>> {
    return this.addNode(flow, flow.opts?.traceparent, flow.opts?.tracestate)
  }

  /**
   * Add multiple independent job trees.
   */
  async addBulk(flows: FlowJobNode<any>[]): Promise<FlowJobResult<any>[]> {
    const results: FlowJobResult<any>[] = []
    for (const flow of flows) {
      results.push(await this.add(flow))
    }
    return results
  }

  /**
   * Inspect an existing flow tree starting at a parent job ID.
   */
  async getFlow(opts: { id: string, queueName: string, depth?: number }): Promise<FlowJobResult<any> | null> {
    const maxDepth = opts.depth !== undefined ? Math.max(0, Math.floor(opts.depth)) : 10
    const queue = this.getQueue(opts.queueName)
    const rootJob = await queue.getJob(opts.id)
    if (!rootJob) return null

    const loadChildren = async (job: Job<any>, remainingDepth: number): Promise<FlowJobResult<any>> => {
      if (remainingDepth <= 0 || !job.dependencies || job.dependencies.length === 0) {
        return { job }
      }
      const childJobs = await Promise.all(job.dependencyRefs.map(ref => this.findQueue(ref.keyPrefix, job.queue).getJob(ref.id)))
      const children: FlowJobResult<any>[] = []
      for (const child of childJobs) {
        if (child) {
          children.push(await loadChildren(child, remainingDepth - 1))
        }
      }
      return children.length > 0 ? { job, children } : { job }
    }

    return loadChildren(rootJob, maxDepth)
  }

  private async addNode<T>(
    node: FlowJobNode<T>,
    inheritedTraceparent?: string,
    inheritedTracestate?: string,
  ): Promise<FlowJobResult<T>> {
    const traceparent = node.opts?.traceparent ?? inheritedTraceparent
    const tracestate = node.opts?.tracestate ?? inheritedTracestate

    const childResults: FlowJobResult<any>[] = []
    const childRefs: JobDependency[] = []

    if (node.children && node.children.length > 0) {
      for (const child of node.children) {
        const res = await this.addNode(child, traceparent, tracestate)
        childResults.push(res)
        childRefs.push({ id: res.job.id, queue: res.job.queue })
      }
    }

    const existingDeps = node.opts?.dependsOn
      ? (Array.isArray(node.opts.dependsOn) ? node.opts.dependsOn : [node.opts.dependsOn])
      : []
    const mergedDeps = [...existingDeps, ...childRefs]

    const queue = this.getQueue(node.queueName)
    const jobOpts: JobOptions = {
      ...node.opts,
      ...(mergedDeps.length > 0 ? { dependsOn: mergedDeps } : {}),
      ...(traceparent ? { traceparent } : {}),
      ...(tracestate ? { tracestate } : {}),
    }

    const job = await queue.add(node.data, jobOpts)
    return childResults.length > 0 ? { job, children: childResults } : { job }
  }

  async close(): Promise<void> {
    const owned = Array.from(this.ownedQueues.values())
    this.ownedQueues.clear()
    await Promise.allSettled(owned.map(q => q.close()))
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close()
  }
}
