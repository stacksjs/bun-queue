import { expect, it } from 'bun:test'
import { listQueues } from '../src'
import { describeBackends } from './backends'

describeBackends('listQueues', ({ config, queue }) => {
  const list = async (client: any, scan = false): Promise<Array<[string, boolean]>> =>
    (await listQueues(client, { prefix: config.prefix, scan })).map(q => [q.name, q.clusterHashTags])

  it('knows the queues in use and forgets obliterated ones', async () => {
    const jobs = queue('emails')
    const cron = queue('team:reports')
    const tagged = queue('tagged', { clusterHashTags: true })
    queue('only opened')
    await jobs.add({})
    await cron.scheduleCron({ cronExpression: '0 0 1 1 *', data: {} })
    await tagged.add({})
    expect(await list(jobs.redisClient)).toEqual([['emails', false], ['tagged', true], ['team:reports', false]])

    await tagged.obliterate()
    expect(await list(jobs.redisClient)).toEqual([['emails', false], ['team:reports', false]])
    await tagged.add({})
    expect((await list(jobs.redisClient)).length).toBe(3)
  })

  it('finds queues of older versions by scanning', async () => {
    const q = queue('emails')
    const client = q.redisClient
    const dead = queue('dead')
    await dead.moveToDeadLetter((await dead.add({})).id, 'broken')
    await client.send('DEL', [`${config.prefix}:queues`])
    expect(await list(client)).toEqual([])
    expect(await list(client, true)).toEqual([['dead', false], ['emails', false], ['tagged', true], ['team:reports', false]])
  })
})
