import { it } from 'bun:test'
import { QueueObservable } from '../src'
import { describeBackends, waitFor } from './backends'

describeBackends('QueueObservable', ({ queue }) => {
  it('starts again after its process died', async () => {
    const q = queue('watched')
    const dead = new QueueObservable(q.redisClient, q.keyPrefix)
    const { id } = await dead.createObservable([q], { interval: 50 })
    await dead.stopObservable(id)
    // What a process leaves behind that did not get to stop it
    await q.redisClient.send('HSET', [`${q.keyPrefix}:observable:${id}`, 'running', 'true'])
    const next = new QueueObservable(q.redisClient, q.keyPrefix)
    next.registerQueues([q])
    await q.redisClient.send('DEL', [`${q.keyPrefix}:observable:${id}:stats`])
    await next.startObservable(id)
    await waitFor(() => next.getObservableStats(id))
    await next.closeAll()
  })
})
