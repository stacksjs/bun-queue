/**
 * Shared real-time WebSocket connection helper for dashboard views.
 * Handles /api/config discovery, auth wsToken appending, single-registration
 * channel subscriptions (preventing duplicate listeners on reconnect), and clean disposal.
 */

export interface DashboardSocketOptions {
  channel?: string
  events: Record<string, (data: any) => void>
  onStatusChange?: (status: 'OPEN' | 'CLOSED') => void
}

export function connectDashboardSocket(options: DashboardSocketOptions): () => void {
  const channelName = options.channel || 'dashboard'
  let ws: any = null
  let disposed = false
  let subscribed = false

  globalThis.fetch('/api/config')
    .then((res: Response) => (res.ok ? res.json() : null))
    .then((cfg: { wsUrl?: string | null, wsToken?: string | null } | null) => {
      if (disposed || !cfg?.wsUrl) {
        options.onStatusChange?.('CLOSED')
        return
      }

      const url = cfg.wsToken
        ? `${cfg.wsUrl}${cfg.wsUrl.includes('?') ? '&' : '?'}token=${encodeURIComponent(cfg.wsToken)}`
        : cfg.wsUrl

      ws = (globalThis as any).stx?.useWebSocket
        ? (globalThis as any).stx.useWebSocket(url, {
            immediate: true,
            onOpen: () => {
              options.onStatusChange?.('OPEN')
              const channel = ws.subscribe(channelName)
              if (!subscribed) {
                subscribed = true
                for (const [eventName, handler] of Object.entries(options.events)) {
                  channel.listen(eventName, handler)
                }
              }
            },
            onClose: () => { options.onStatusChange?.('CLOSED') },
            onError: () => { options.onStatusChange?.('CLOSED') },
          })
        : null
    })
    .catch(() => {
      options.onStatusChange?.('CLOSED')
    })

  return () => {
    disposed = true
    if (ws && typeof ws.close === 'function') {
      ws.close()
    }
  }
}
