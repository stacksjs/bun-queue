import type { ApiStoreHandle } from './createApiStore'
import { createApiStore } from './createApiStore'

export const useDependencies: () => ApiStoreHandle<Record<string, any>> = createApiStore<Record<string, any>>('dependencies', '/api/dependencies', { nodes: [], links: [] })
