import type { ReactiveState } from './createApiStore'

export interface SidebarStore {
  collapsed: ReactiveState<boolean>
  mobileOpen: ReactiveState<boolean>
  toggle: () => void
  toggleMobile: () => void
  closeMobile: () => void
}

/**
 * Sidebar collapse & mobile drawer state store with persistence.
 */
export function useSidebar(): SidebarStore {
  return defineStore('sidebar', (): SidebarStore => {
    const collapsed = state(false)
    const mobileOpen = state(false)
    function toggle(): void { collapsed.set(!collapsed()) }
    function toggleMobile(): void { mobileOpen.set(!mobileOpen()) }
    function closeMobile(): void { mobileOpen.set(false) }
    return { collapsed, mobileOpen, toggle, toggleMobile, closeMobile }
  }, { persist: true })
}
