import { it } from 'bun:test'
import { QueueObservable } from '../src'
import { describeBackends, waitFor } from './backends'

describeBackends('QueueObservable', ({ queue }) => {
  it('starts again after its process died', async () => {
    const q = queue('watched')
    const { id } = await new QueueObservable(q.redisClient, q.keyPrefix).createObservable([q], { interval: 50 })
    const next = new QueueObservable(q.redisClient, q.keyPrefix)
    next.registerQueues([q])
    await q.redisClient.send('DEL', [`${q.keyPrefix}:observable:${id}:stats`])
    await next.startObservable(id)
    await waitFor(() => next.getObservableStats(id))
    await next.closeAll()
  })
})
