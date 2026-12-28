/**
 * Formatting utilities for timestamps, durations, route params, and status labels.
 */

/** Format timestamp to locale string */
export function formatTime(ts: string | number | null | undefined): string {
  if (!ts) return '\u2014'
  const date = new Date(ts)
  return Number.isNaN(date.getTime()) ? String(ts) : date.toLocaleString()
}

/** Format duration in ms (accurately renders 0ms and sub-second durations) */
export function formatDuration(duration: number | null | undefined): string {
  if (duration == null || !Number.isFinite(duration)) return '\u2014'
  if (duration < 1000) return `${Math.round(duration)}ms`
  return `${(duration / 1000).toFixed(1)}s`
}

/** Format current time for event log */
export function formatEventTime(): string {
  return new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

/** Safely decode a URL route parameter without throwing on malformed percent-encoding */
export function safeDecodeParam(raw: string | null | undefined): string {
  if (!raw) return ''
  try {
    return decodeURIComponent(raw)
  }
  catch {
    return raw
  }
}

/** Queue/batch status to display label */
export function statusLabel(status: string): string {
  const map: Record<string, string> = {
    active: 'Active',
    paused: 'Paused',
    idle: 'Idle',
    stopped: 'Stopped',
    completed: 'Completed',
    completed_with_failures: 'Partial',
    failed: 'Failed',
    waiting: 'Waiting',
    delayed: 'Delayed',
    blocked: 'Blocked',
  }
  return map[status] || status
}
