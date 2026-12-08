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
      let requestSeq = 0

      async function fetchData(): Promise<void> {
        const seq = ++requestSeq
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
          const next = await res.json()
          if (seq !== requestSeq) return
          data.set(next)
          hasLoaded = true
        }
        catch (e: any) {
          if (seq !== requestSeq) return
          error.set(e?.message || 'Request failed')
        }
        finally {
          if (seq === requestSeq) {
            loading.set(false)
            refreshing.set(false)
          }
        }
      }

      onMount(fetchData)
      return { data, loading, refreshing, error, refetch: fetchData }
    })
  }
}
