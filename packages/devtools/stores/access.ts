import { createApiStore } from './createApiStore'

const useConfig = createApiStore<{ readOnly: boolean }>('access', '/api/config', { readOnly: true })

/** Whether this dashboard may change anything. Until the server has said so, it may not. */
export function useAccess(): { canEdit: () => boolean } {
  const config = useConfig()
  return { canEdit: () => !config.data().readOnly }
}
