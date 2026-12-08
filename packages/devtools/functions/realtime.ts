/**
 * Shared real-time WebSocket connection helper for dashboard views.
 * - Fetches a fresh single-use `wsToken` from `/api/config` on every connect/reconnect.
 * - Authenticates via `Sec-WebSocket-Protocol: bun-queue-token.<hex>` (never leaks token in URL query).
 * - Uses exponential backoff with jitter capped at 30s and never permanently stops reconnecting.
 */

export interface DashboardSocketOptions {
  channel?: string
  events: Record<string, (data: any) => void>
  onStatusChange?: (status: 'OPEN' | 'CLOSED') => void
}

const INITIAL_RETRY_MS = 1_000
const MAX_RETRY_MS = 30_000

export function connectDashboardSocket(options: DashboardSocketOptions): () => void {
  const channelName = options.channel || 'dashboard'
  let socket: WebSocket | null = null
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let disposed = false
  let attempt = 0

  function scheduleReconnect(): void {
    if (disposed) return
    if (retryTimer !== null) return
    const baseDelay = Math.min(MAX_RETRY_MS, INITIAL_RETRY_MS * Math.pow(2, Math.min(attempt, 6)))
    const jitter = Math.floor(Math.random() * Math.min(1_000, Math.floor(baseDelay * 0.25)))
    attempt += 1
    retryTimer = setTimeout(() => {
      retryTimer = null
      void connect()
    }, baseDelay + jitter)
  }

  async function connect(): Promise<void> {
    if (disposed) return
    try {
      const res = await globalThis.fetch('/api/config')
      if (disposed) return
      if (!res.ok) {
        options.onStatusChange?.('CLOSED')
        scheduleReconnect()
        return
      }
      const cfg = (await res.json()) as { wsUrl?: string | null, wsToken?: string | null }
      if (disposed) return
      if (!cfg?.wsUrl) {
        options.onStatusChange?.('CLOSED')
        return
      }

      const protocols = cfg.wsToken ? [`bun-queue-token.${cfg.wsToken}`] : undefined
      const ws = protocols ? new WebSocket(cfg.wsUrl, protocols) : new WebSocket(cfg.wsUrl)
      socket = ws

      ws.addEventListener('open', () => {
        if (disposed || socket !== ws) {
          ws.close()
          return
        }
        attempt = 0
        options.onStatusChange?.('OPEN')
        try {
          ws.send(JSON.stringify({ type: 'subscribe', channel: channelName }))
        }
        catch {
          // ignore send error on immediately closing socket
        }
      })

      ws.addEventListener('message', (evt: MessageEvent) => {
        if (disposed) return
        try {
          const msg = JSON.parse(typeof evt.data === 'string' ? evt.data : String(evt.data)) as Record<string, any>
          const eventName = typeof msg.event === 'string'
            ? msg.event
            : typeof msg.type === 'string'
              ? msg.type
              : ''
          if (!eventName) return
          const handler = options.events[eventName]
          if (typeof handler === 'function') {
            handler(msg.data ?? msg)
          }
        }
        catch {
          // ignore non-JSON frames
        }
      })

      ws.addEventListener('close', () => {
        if (socket === ws) {
          socket = null
        }
        options.onStatusChange?.('CLOSED')
        scheduleReconnect()
      })

      ws.addEventListener('error', () => {
        options.onStatusChange?.('CLOSED')
      })
    }
    catch {
      options.onStatusChange?.('CLOSED')
      scheduleReconnect()
    }
  }

  void connect()

  return () => {
    disposed = true
    if (retryTimer !== null) {
      clearTimeout(retryTimer)
      retryTimer = null
    }
    if (socket) {
      const toClose = socket
      socket = null
      try {
        toClose.close()
      }
      catch {
        // ignore close errors
      }
    }
  }
}
