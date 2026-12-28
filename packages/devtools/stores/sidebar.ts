import type { ReactiveState } from './createApiStore'

export interface SidebarStore {
  collapsed: ReactiveState<boolean>
  mobileOpen: ReactiveState<boolean>
  toggle: () => void
  toggleMobile: () => void
  closeMobile: () => void
}

/**
 * Whether the sidebar is collapsed, which is remembered, and whether the menu for phones is open.
 */
export function useSidebar(): SidebarStore {
  return defineStore('sidebar', (): SidebarStore => {
    const collapsed = state(false)
    const mobileOpen = state(false)
    function toggle(): void { collapsed.set(!collapsed()) }
    function toggleMobile(): void { mobileOpen.set(!mobileOpen()) }
    function closeMobile(): void { mobileOpen.set(false) }
    return { collapsed, mobileOpen, toggle, toggleMobile, closeMobile }
  }, { persist: { pick: ['collapsed'] } })
}
