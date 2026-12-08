import type { ApiStoreHandle } from './createApiStore'
import { createApiStore } from './createApiStore'

export const useBatches: () => ApiStoreHandle<any[]> = createApiStore<any[]>('batches', '/api/batches', [])
