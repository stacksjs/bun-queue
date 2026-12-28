import type { QueueDriverName } from '../src'
import { expect, it } from 'bun:test'
import { FailedJobManager } from '../src'
import { describeBackends } from './backends'

describeBackends('records of failed jobs', ({ config }) => {
  function open(options: { prefix?: string, maxAge?: number, maxCount?: number } = {}): FailedJobManager {
    const { prefix = config.prefix, ...limits } = options
    return new FailedJobManager(config.driver as QueueDriverName, { queueConfig: { ...config, prefix }, ...limits })
  }
  const log = (manager: FailedJobManager, queue: string): Promise<string> => manager.log('main', queue, '{}', new Error('no'))
  const names = async (manager: FailedJobManager): Promise<string[]> => (await manager.all()).map(job => job.queue)

  it('are dropped beyond the limits', async () => {
    using some = open({ maxCount: 2 })
    for (const queue of ['a', 'b', 'c', 'd']) {
      await log(some, queue)
      await Bun.sleep(2)
    }
    expect(await names(some)).toEqual(['c', 'd'])

    using recent = open({ maxAge: 30 })
    await Bun.sleep(40)
    await log(recent, 'e')
    expect(await names(recent)).toEqual(['e'])
    await recent.flush()
    expect(() => open({ maxCount: -1 })).toThrow('maxCount')
  })

  if (config.driver !== 'database') {
    it('belong to the prefix of their queues', async () => {
      using mine = open()
      using other = open({ prefix: `${config.prefix}-other` })
      await log(mine, 'mine')
      expect(await names(other)).toEqual([])
      expect(await names(mine)).toEqual(['mine'])
      await mine.flush()
    })
  }
})
