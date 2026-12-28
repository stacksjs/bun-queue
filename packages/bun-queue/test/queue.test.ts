import { describe, expect, test } from 'bun:test'
import { JobBase } from '../src/job-base'
import { QueueManager } from '../src/queue-manager'

class TestJob extends JobBase {
  async handle(data: any): Promise<string> {
    return `Processed: ${data}`
  }
}

class _TestJobWithTries extends JobBase {
  tries = 5
  timeout = 10000

  async handle(data: any): Promise<string> {
    if (data.shouldFail) {
      throw new Error('Job failed')
    }
    return `Success: ${data.value}`
  }
}

class TestUniqueJob extends JobBase {
  uniqueId(): string {
    return 'unique-test-job'
  }

  async handle(): Promise<string> {
    return 'unique job processed'
  }
}

describe('JobBase', () => {
  test('should create job instance with default properties', () => {
    const job = new TestJob()
    expect(job.tries).toBeUndefined()
    expect(job.deleteWhenMissingModels).toBe(false)
    expect(job.failOnTimeout).toBe(false)
    expect(job.middleware).toEqual([])
    expect(job.tags).toEqual([])
  })

  test('should configure job with fluent methods', () => {
    const job = new TestJob()
      .onQueue('high-priority')
      .onConnection('redis')
      .withDelay(5000)
      .withTries(5)
      .withTimeout(30000)
      .withTags('test', 'urgent')

    expect(job.queue).toBe('high-priority')
    expect(job.connection).toBe('redis')
    expect(job.delay).toBe(5000)
    expect(job.tries).toBe(5)
    expect(job.timeout).toBe(30000)
    expect(job.tags).toEqual(['test', 'urgent'])
  })

  test('should execute synchronously with dispatchSync', async () => {
    const job = new TestJob()
    const result = await job.dispatchSync({ test: 'data' })
    expect(result).toBe('Processed: [object Object]')
  })

  test('should dispatch conditionally with dispatchIf', async () => {
    const job = new TestJob()

    // Mock the dispatch method to avoid queue initialization
    job.dispatch = async () => ({ id: 'test-job', data: {} }) as any

    const result1 = await job.dispatchIf(true, 'test')
    expect(result1).not.toBeNull()

    const result2 = await job.dispatchIf(false, 'test')
    expect(result2).toBeNull()
  })

  test('should dispatch conditionally with dispatchUnless', async () => {
    const job = new TestJob()

    // Mock the dispatch method to avoid queue initialization
    job.dispatch = async () => ({ id: 'test-job', data: {} }) as any

    const result1 = await job.dispatchUnless(false, 'test')
    expect(result1).not.toBeNull()

    const result2 = await job.dispatchUnless(true, 'test')
    expect(result2).toBeNull()
  })

  test('should configure delay with dispatchAfter without mutating original job', async () => {
    const job = new TestJob()
    let dispatchedDelay: number | undefined

    // Mock the dispatch method to avoid queue initialization
    job.dispatch = async function (this: TestJob) {
      dispatchedDelay = this.delay
      return { id: 'test-job', data: {} } as any
    }

    await job.dispatchAfter(1000, 'test')
    expect(dispatchedDelay).toBe(1000)
    expect(job.delay).toBeUndefined()
  })

  test('should support unique jobs', () => {
    const job = new TestUniqueJob()
    expect(job.uniqueId()).toBe('unique-test-job')
  })
})

describe('Queue Manager', () => {
  test('should create queue manager with config', () => {
    const config = {
      default: 'memory',
      connections: {
        memory: {
          driver: 'memory' as const,
          maxConcurrency: 5,
        },
      },
    }
    const manager = new QueueManager(config)
    expect(manager).toBeDefined()
  })
})
