declare function defineStore<T>(
  name: string,
  setup: () => T,
  options?: { persist?: boolean },
): T

declare function state<T>(initialValue: T): {
  (): T
  set: (value: T) => void
}

declare function onMount(cb: () => void | (() => void) | Promise<void>): void
