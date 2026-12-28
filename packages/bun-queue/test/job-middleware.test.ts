import type { JobContract, JobMiddleware, QueueManagerConfig } from '../src'
import { afterEach, describe, expect, it } from 'bun:test'
import { getQueueManager, JobBase, MemoryStore, middleware, QueueManager, registerJob, registerMiddleware, setQueueManager } from '../src'
import { waitFor } from './backends'

const ran: string[] = []

class Note implements JobMiddleware {
  constructor(private readonly text: string) {}

  async handle(_job: JobContract, next: () => Promise<any>): Promise<any> {
    ran.push(this.text)
    return next()
  }
}

/** Not registered, so it can't be stored. */
class Secret extends Note {}

class Plain extends JobBase {
  override tries = 1

  async handle(): Promise<void> {
    ran.push('handled')
  }
}

const previous = getQueueManager()
let manager: QueueManager
function open(): QueueManager {
  manager = new QueueManager({
    default: 'main',
    connections: { main: { driver: 'memory', memory: { store: new MemoryStore() }, logLevel: 'silent' } },
  } as QueueManagerConfig)
  setQueueManager(manager)
  return manager
}
afterEach(async () => {
  ran.length = 0
  setQueueManager(previous)
  await manager?.close()
})

/** Dispatch a job and return what ran for it. */
async function runQueued(job: JobBase): Promise<string[]> {
  const queue = open().queue('default')
  queue.processJobs(1)
  const queued = await job.dispatch()
  await waitFor(async () => (await queue.getJob(queued.id))!.finishedOn)
  const { failedReason } = (await queue.getJob(queued.id))!
  return failedReason ? [...ran, failedReason] : [...ran]
}

describe('middleware of queued jobs', () => {
  it('comes along when it was added to the job', async () => {
    registerMiddleware(Note)
    expect(await runQueued(new Plain().withMiddleware(new Note('one'), new Note('two')))).toEqual(['one', 'two', 'handled'])
  })

  it('comes from a field, also if the constructor has parameters', async () => {
    registerMiddleware(Note)
    class Tenant extends Plain {
      override middleware: JobMiddleware[]
      constructor(tenant: string) {
        super()
        this.middleware = [new Note(tenant)]
      }
    }
    expect(await runQueued(new Tenant('acme'))).toEqual(['acme', 'handled'])
  })

  it('may have functions if the class sets it', async () => {
    registerMiddleware(Note)
    class Fields extends Plain {
      override middleware = [middleware.skipIf(() => void ran.push('checked') as unknown as boolean), new Secret('secret')]
    }
    expect(await runQueued(new Fields().withMiddleware(new Note('added')))).toEqual(['checked', 'secret', 'added', 'handled'])

    ran.length = 0
    class Static extends Plain {
      static middleware(): JobMiddleware[] {
        return [new Secret('static')]
      }
    }
    expect(await runQueued(new Static())).toEqual(['static', 'handled'])
    ran.length = 0
    await new Static().dispatchSync()
    expect(ran).toEqual(['static', 'handled'])
  })

  it('is not dropped silently', async () => {
    const queue = open().queue('default')
    await expect(new Plain().withMiddleware(new Secret('x')).dispatch()).rejects.toThrow('registerMiddleware(Secret)')
    await expect(new Plain().withMiddleware(middleware.skipIf(() => true)).dispatch()).rejects.toThrow('has functions or objects in it')
    expect((await queue.getJobCounts()).waiting).toBe(0)

    class Broken extends Plain {
      static middleware(): JobMiddleware[] {
        if (ran.push('asked') > 1) throw new Error('no connection')
        return []
      }
    }
    expect(await runQueued(new Broken())).toEqual(['asked', 'asked', 'no connection'])
  })

  it('can be taken off a job', async () => {
    class Fields extends Plain {
      override middleware: JobMiddleware[] = [new Secret('secret')]
    }
    const job = new Fields()
    job.middleware = []
    expect(await runQueued(job)).toEqual(['handled'])
  })
})

it('job classes are stored under the name they were registered with', async () => {
  class Short extends Plain {}
  registerJob(Short, 'reports.Short')
  expect(await runQueued(Object.assign(Object.create(Short.prototype), { tries: 1 }))).toEqual(['handled'])
})
