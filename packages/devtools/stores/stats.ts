import type { ApiStoreHandle } from './createApiStore'
import { createApiStore } from './createApiStore'

export const useStats: () => ApiStoreHandle<Record<string, any>> = createApiStore<Record<string, any>>('stats', '/api/stats', {})
