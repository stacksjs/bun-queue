import type { ApiStoreHandle } from './createApiStore'
import { createApiStore } from './createApiStore'

export const useJobs: () => ApiStoreHandle<any[]> = createApiStore<any[]>('jobs', '/api/jobs', [])
