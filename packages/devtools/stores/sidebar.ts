/**
 * Sidebar collapse & mobile drawer state store with persistence.
 */
export function useSidebar() {
  return defineStore('sidebar', () => {
    const collapsed = state(false)
    const mobileOpen = state(false)
    function toggle() { collapsed.set(!collapsed()) }
    function toggleMobile() { mobileOpen.set(!mobileOpen()) }
    function closeMobile() { mobileOpen.set(false) }
    return { collapsed, mobileOpen, toggle, toggleMobile, closeMobile }
  }, { persist: true })
}
