import { createApiStore } from './createApiStore'

export const useJobs = createApiStore<any[]>('jobs', '/api/jobs', [])
