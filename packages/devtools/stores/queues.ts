import type { ApiStoreHandle } from './createApiStore'
import { createApiStore } from './createApiStore'

export const useQueues: () => ApiStoreHandle<any[]> = createApiStore<any[]>('queues', '/api/queues', [])
