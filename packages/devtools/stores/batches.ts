import { createApiStore } from './createApiStore'

export const useBatches = createApiStore<any[]>('batches', '/api/batches', [])
