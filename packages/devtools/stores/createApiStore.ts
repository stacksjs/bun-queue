export interface ReactiveState<T> {
  (): T
  set: (value: T) => void
}

export interface ApiStoreHandle<T> {
  data: ReactiveState<T>
  loading: ReactiveState<boolean>
  refreshing: ReactiveState<boolean>
  error: ReactiveState<string | null>
  refetch: () => Promise<void>
}

/**
 * Shared factory for API-backed STX reactive stores.
 * Separates initial `loading` from background `refreshing` so WebSocket-triggered
 * refetches never unmount or flicker already-rendered tables/cards.
 */
export function createApiStore<T>(name: string, endpoint: string, initialValue: T): () => ApiStoreHandle<T> {
  return function useApiStore(): ApiStoreHandle<T> {
    return defineStore(name, (): ApiStoreHandle<T> => {
      const data = state<T>(initialValue)
      const loading = state(true)
      const refreshing = state(false)
      const error = state<string | null>(null)
      let hasLoaded = false
      let running: Promise<void> | null = null
      let outdated = false

      /** Load the data, or load it again after a request that is already running. */
      function refetch(): Promise<void> {
        if (running) {
          outdated = true
          return running
        }
        running = (async () => {
          do {
            outdated = false
            await fetchData()
          } while (outdated)
        })().finally(() => { running = null })
        return running
      }

      async function fetchData(): Promise<void> {
        if (!hasLoaded) {
          loading.set(true)
        }
        else {
          refreshing.set(true)
        }
        error.set(null)
        try {
          const res = await globalThis.fetch(endpoint)
          if (!res.ok) throw new Error(`HTTP ${res.status}`)
          data.set(await res.json())
          hasLoaded = true
        }
        catch (e: any) {
          error.set(e?.message || 'Request failed')
        }
        finally {
          loading.set(false)
          refreshing.set(false)
        }
      }

      onMount(refetch)
      return { data, loading, refreshing, error, refetch }
    })
  }
}
