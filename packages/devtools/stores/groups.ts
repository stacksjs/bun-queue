import type { ApiStoreHandle } from './createApiStore'
import { createApiStore } from './createApiStore'

export const useGroups: () => ApiStoreHandle<any[]> = createApiStore<any[]>('groups', '/api/groups', [])
