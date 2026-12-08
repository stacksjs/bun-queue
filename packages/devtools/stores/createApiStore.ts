export interface ReactiveState<T> {
  (): T
  set: (value: T) => void
}

export interface ApiStoreHandle<T> {
  data: ReactiveState<T>
  loading: ReactiveState<boolean>
  error: ReactiveState<string | null>
  refetch: () => Promise<void>
}

/**
 * Shared factory for API-backed STX reactive stores.
 */
export function createApiStore<T>(name: string, endpoint: string, initialValue: T): () => ApiStoreHandle<T> {
  return function useApiStore(): ApiStoreHandle<T> {
    return defineStore(name, (): ApiStoreHandle<T> => {
      const data = state<T>(initialValue)
      const loading = state(true)
      const error = state<string | null>(null)

      async function fetchData(): Promise<void> {
        loading.set(true)
        error.set(null)
        try {
          const res = await globalThis.fetch(endpoint)
          if (!res.ok) throw new Error(`HTTP ${res.status}`)
          data.set(await res.json())
        }
        catch (e: any) {
          error.set(e?.message || 'Request failed')
        }
        finally {
          loading.set(false)
        }
      }

      onMount(fetchData)
      return { data, loading, error, refetch: fetchData }
    })
  }
}
