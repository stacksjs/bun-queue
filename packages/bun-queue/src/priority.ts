/** Orders jobs of the same priority; the scripts count up to this and start over. */
const SEQUENCE_SIZE = 1_000_000_000
const MAX_PRIORITY = 1_000_000

function clampPriority(priority: number): number {
  return Math.max(-MAX_PRIORITY, Math.min(MAX_PRIORITY, Math.floor(priority)))
}

/**
 * Score of a job in the `prioritized` sorted set: a higher priority has a lower score and runs
 * first. The queue itself takes `sequence` from Redis, which keeps the order across processes.
 */
export function encodePriorityScore(priority: number, sequence = 0): number {
  const place = ((Math.floor(sequence) % SEQUENCE_SIZE) + SEQUENCE_SIZE) % SEQUENCE_SIZE
  return (MAX_PRIORITY - clampPriority(priority)) * SEQUENCE_SIZE + place
}

/** The lowest score a negative priority has. Jobs without a priority run before those. */
export const NEGATIVE_PRIORITY_SCORE: number = encodePriorityScore(-1)

/**
 * Return the inclusive `[min, max]` score range covering all jobs at `priority`.
 */
export function priorityScoreRange(priority: number): [number, number] {
  const min = encodePriorityScore(priority)
  return [min, min + SEQUENCE_SIZE - 1]
}

/**
 * Decode the priority level back from an encoded score.
 */
export function decodePriorityFromScore(score: number): number {
  return MAX_PRIORITY - Math.floor(score / SEQUENCE_SIZE)
}

/**
 * The priority the scripts sort a job by, or '' for a job that waits in line with the others:
 * no priority and priority 0 are the same.
 */
export function priorityArg(priority: number | undefined): string {
  if (typeof priority !== 'number' || !Number.isFinite(priority)) return ''
  const level = clampPriority(priority)
  return level === 0 ? '' : String(level)
}
