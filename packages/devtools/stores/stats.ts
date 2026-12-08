import { createApiStore } from './createApiStore'

export const useStats = createApiStore<Record<string, any>>('stats', '/api/stats', {})
