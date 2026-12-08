import { createApiStore } from './createApiStore'

export const useQueues = createApiStore<any[]>('queues', '/api/queues', [])
