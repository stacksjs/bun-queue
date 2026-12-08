import { createApiStore } from './createApiStore'

export const useGroups = createApiStore<any[]>('groups', '/api/groups', [])
