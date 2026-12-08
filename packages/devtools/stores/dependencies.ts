import { createApiStore } from './createApiStore'

export const useDependencies = createApiStore<Record<string, any>>('dependencies', '/api/dependencies', { nodes: [], links: [] })
