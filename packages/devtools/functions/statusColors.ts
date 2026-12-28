/**
 * Status color utilities for badges, progress bars, dots, and health indicators.
 */

/** Badge classes for job and batch statuses (active = indigo) */
export function badgeClass(status: string): string {
  const map: Record<string, string> = {
    completed: 'bg-emerald-500/15 text-emerald-400',
    finished: 'bg-emerald-500/15 text-emerald-400',
    completed_with_failures: 'bg-amber-500/15 text-amber-400',
    failed: 'bg-red-500/15 text-red-400',
    stalled: 'bg-red-500/15 text-red-400',
    processing: 'bg-indigo-500/15 text-indigo-400',
    active: 'bg-indigo-500/15 text-indigo-400',
    waiting: 'bg-amber-500/15 text-amber-400',
    pending: 'bg-amber-500/15 text-amber-400',
    delayed: 'bg-sky-500/15 text-sky-400',
    paused: 'bg-amber-500/15 text-amber-400',
    blocked: 'bg-violet-500/15 text-violet-400',
    idle: 'bg-zinc-500/15 text-zinc-400',
    stopped: 'bg-red-500/15 text-red-400',
  }
  return map[status] || 'bg-zinc-500/15 text-zinc-400'
}

/** Badge classes for queue health statuses (active = emerald) */
export function queueBadgeClass(status: string): string {
  const map: Record<string, string> = {
    active: 'bg-emerald-500/15 text-emerald-400',
    paused: 'bg-amber-500/15 text-amber-400',
    idle: 'bg-zinc-500/15 text-zinc-400',
    stopped: 'bg-red-500/15 text-red-400',
    completed: 'bg-emerald-500/15 text-emerald-400',
    completed_with_failures: 'bg-amber-500/15 text-amber-400',
    failed: 'bg-red-500/15 text-red-400',
    waiting: 'bg-amber-500/15 text-amber-400',
    pending: 'bg-amber-500/15 text-amber-400',
    delayed: 'bg-sky-500/15 text-sky-400',
  }
  return map[status] || 'bg-zinc-500/15 text-zinc-400'
}

/** Progress bar color class by status */
export function progressBarColorClass(status: string): string {
  const map: Record<string, string> = {
    completed: 'bg-emerald-500',
    finished: 'bg-emerald-500',
    completed_with_failures: 'bg-amber-500',
    failed: 'bg-red-500',
    processing: 'bg-indigo-500',
    active: 'bg-indigo-500',
    pending: 'bg-amber-500',
    waiting: 'bg-amber-500',
    paused: 'bg-amber-500',
  }
  return map[status] || 'bg-indigo-500'
}

/** Dot color for monitoring events */
export function dotColor(dot: string): string {
  const map: Record<string, string> = {
    completed: 'bg-emerald-500',
    started: 'bg-indigo-500',
    failed: 'bg-red-500',
    queued: 'bg-amber-500',
    paused: 'bg-amber-400',
    info: 'bg-sky-400',
  }
  return map[dot] || 'bg-zinc-400'
}

/** Health indicator color based on error rate */
export function healthColor(errorRateValue: number): string {
  if (errorRateValue > 5) return 'bg-red-500'
  if (errorRateValue > 1) return 'bg-amber-500'
  return 'bg-emerald-500'
}
