import type { ScriptName } from '../commands/scripts'
import { REMEMBERED_OUTCOMES } from '../commands/scripts'
import { encodePriorityScore, NEGATIVE_PRIORITY_SCORE } from '../priority'

/**
 * Low-level synchronous Redis primitive interface shared by MemoryRedisClient
 * and DatabaseRedisClient (which wraps execution in a SQLite transaction).
 */
export interface SyncRedisOps {
  get: (key: string) => string | null
  set: (key: string, value: string, opts?: { nx?: boolean, px?: number, ex?: number }) => 'OK' | null
  del: (...keys: string[]) => number
  exists: (key: string) => number
  type: (key: string) => 'string' | 'hash' | 'list' | 'set' | 'zset' | 'none'
  incr: (key: string) => number
  expire: (key: string, seconds: number) => number
  pexpire: (key: string, ms: number) => number
  /** Remaining TTL in ms, -1 without an expiry, -2 when the key does not exist. */
  pttl: (key: string) => number
  hget: (key: string, field: string) => string | null
  hgetall: (key: string) => Record<string, string>
  hexists: (key: string, field: string) => number
  hset: (key: string, ...fieldValues: string[]) => number
  hdel: (key: string, ...fields: string[]) => number
  hincrby: (key: string, field: string, increment: number) => number
  lpush: (key: string, ...values: string[]) => number
  rpush: (key: string, ...values: string[]) => number
  lpop: (key: string) => string | null
  lrange: (key: string, start: number, stop: number) => string[]
  lrem: (key: string, count: number, value: string) => number
  ltrim: (key: string, start: number, stop: number) => 'OK'
  lpos: (key: string, value: string) => number | null
  llen: (key: string) => number
  sadd: (key: string, ...members: string[]) => number
  srem: (key: string, ...members: string[]) => number
  smembers: (key: string) => string[]
  sismember: (key: string, member: string) => number
  scard: (key: string) => number
  zadd: (key: string, score: number, member: string) => number
  zrem: (key: string, ...members: string[]) => number
  zscore: (key: string, member: string) => string | null
  zcard: (key: string) => number
  zrange: (key: string, start: number, stop: number, withScores?: boolean) => string[]
  zrangebyscore: (key: string, min: number, max: number, limit?: { offset: number, count: number }) => string[]
  zremrangebyscore: (key: string, min: number, max: number) => number
}

function parseScoreBound(raw: string): number {
  if (raw === '-inf') return Number.NEGATIVE_INFINITY
  if (raw === '+inf' || raw === 'inf') return Number.POSITIVE_INFINITY
  return Number(raw)
}

function parseLease(val: string | null): { ts: number | null, token: string } | null {
  if (!val) return null
  const sep = val.indexOf(':')
  if (sep === -1) {
    const asNum = Number(val)
    return { ts: Number.isFinite(asNum) ? asNum : null, token: val }
  }
  const ts = Number(val.slice(0, sep))
  return {
    ts: Number.isFinite(ts) ? ts : null,
    token: val.slice(sep + 1),
  }
}

function toFiniteNumber(raw: string | null | undefined): number | null {
  if (raw === null || raw === undefined || raw === '') return null
  const n = Number(raw)
  return Number.isFinite(n) ? n : null
}

/** Take a job that was not running out of the state it was in, see `LEAVE_IDLE_STATE`. */
function leaveIdleState(ops: SyncRedisOps, targetKey: string, idleKeys: string[], jobId: string): void {
  const [waiting, prioritized, delayed, paused, delayedPriorities, dependencyWait, otherFinished] = idleKeys
  for (const list of [targetKey, waiting, paused, otherFinished]) ops.lrem(list, 0, jobId)
  ops.zrem(prioritized, jobId)
  ops.zrem(delayed, jobId)
  ops.hdel(delayedPriorities, jobId)
  ops.srem(dependencyWait, jobId)
}

/** The `remember` function of the Lua scripts. */
function remember(ops: SyncRedisOps, key: string, now: string, outcome: 'c:' | 'f:', ids: string[]): void {
  for (const id of ids) ops.zadd(key, Number(now), `${outcome}${id}`)
  const excess = ops.zcard(key) - REMEMBERED_OUTCOMES
  if (excess > 0) ops.zrem(key, ...ops.zrange(key, 0, excess - 1))
}

/** The `rank` function of the Lua scripts. */
function rank(ops: SyncRedisOps, sequenceKey: string, priority: string | number): number {
  return encodePriorityScore(Number(priority), ops.incr(sequenceKey))
}

/**
 * Execute any bundled bun-queue script synchronously against a SyncRedisOps backend.
 * Semantics match the Lua scripts in `src/commands/scripts.ts` 1:1.
 */
export function executeBundledScriptSync(
  ops: SyncRedisOps,
  name: ScriptName,
  keys: string[],
  args: string[],
): any {
  switch (name) {
    case 'rateLimit': {
      const rateLimitKey = keys[0]
      const max = Number(args[0])
      const duration = Number(args[1])
      const now = Number(args[2])
      const memberId = args[3]
      const peekOnly = args[4] === '1'

      ops.zremrangebyscore(rateLimitKey, Number.NEGATIVE_INFINITY, now - duration)
      let tokenCount = ops.zcard(rateLimitKey)
      const limited = tokenCount >= max ? 1 : 0

      let timeToReset = 0
      if (tokenCount > 0) {
        const oldest = ops.zrange(rateLimitKey, 0, 0, true)
        if (oldest.length >= 2) {
          timeToReset = Math.max(0, (Number(oldest[1]) + duration) - now)
        }
      }

      if (limited === 0 && !peekOnly) {
        ops.zadd(rateLimitKey, now, memberId)
        if (duration > 0) {
          ops.pexpire(rateLimitKey, Math.ceil(duration))
        }
        tokenCount += 1
        if (timeToReset === 0) {
          timeToReset = duration
        }
      }

      const remaining = Math.max(0, max - tokenCount)
      return [limited, remaining, timeToReset]
    }

    case 'reserveStart': {
      const [startsKey, plannedKey, jobKey] = keys
      const [jobId, ...rest] = args
      const [max, duration, now] = rest.map(Number)
      const member = args[4]
      ops.zremrangebyscore(startsKey, Number.NEGATIVE_INFINITY, now - duration)
      ops.zremrangebyscore(plannedKey, Number.NEGATIVE_INFINITY, now - duration)
      const wasPlanned = jobId !== '' && ops.zrem(plannedKey, jobId) === 1
      const started = ops.zcard(startsKey)
      const planned = ops.zcard(plannedKey)

      if (started < max && (wasPlanned || started + planned < max)) {
        if (jobId !== '') {
          ops.zadd(startsKey, now, member)
          ops.pexpire(startsKey, duration)
          ops.hset(jobKey, 'processedOn', String(now))
        }
        return 0
      }

      let startAt: number
      if (!wasPlanned && planned >= max) {
        startAt = Math.max(now, Number(ops.zrange(plannedKey, -max, -max, true)[1])) + duration
      }
      else {
        const back = wasPlanned ? max : max - planned
        startAt = Number(ops.zrange(startsKey, -back, -back, true)[1]) + duration
      }
      if (jobId !== '') {
        ops.zadd(plannedKey, startAt, jobId)
        ops.pexpire(plannedKey, startAt - now + duration)
      }
      return startAt
    }

    case 'addJob': {
      const [jobKey, waitingKey, delayedKey, prioritizedKey, delayedPrioritiesKey, dedupKey, sequenceKey, depWaitKey, pendingDepsKey] = keys
      const [jobId, mode, processAt, priority, dedupTtlStr, extend, maxSizeStr, policy] = args
      if (ops.exists(jobKey) === 1) {
        return [0]
      }
      const dedupTtl = toFiniteNumber(dedupTtlStr)

      if (dedupTtl !== null) {
        const holder = ops.get(dedupKey)
        if (holder !== null) {
          if (extend === '1' && dedupTtl > 0) {
            ops.pexpire(dedupKey, dedupTtl)
          }
          return [2, holder]
        }
      }

      const maxSize = toFiniteNumber(maxSizeStr) ?? 0
      let dropped: string | null = null
      if (maxSize > 0 && ops.llen(waitingKey) + ops.zcard(delayedKey) + ops.zcard(prioritizedKey) >= maxSize) {
        if (policy !== 'dropOldest') return [3]
        dropped = ops.lpop(waitingKey)
        if (dropped === null) {
          const [lowest] = ops.zrange(prioritizedKey, -1, -1)
          const sourceKey = lowest !== undefined ? prioritizedKey : delayedKey
          dropped = lowest ?? ops.zrange(delayedKey, 0, 0)[0]
          ops.zrem(sourceKey, dropped)
        }
      }

      if (dedupTtl !== null) {
        ops.set(dedupKey, jobId, dedupTtl > 0 ? { px: dedupTtl } : undefined)
      }

      const dependencies = args.slice(9, 9 + Number(args[8]))
      ops.hset(jobKey, ...args.slice(9 + dependencies.length))

      if (mode === 'delay') {
        if (priority !== '') {
          ops.hset(delayedPrioritiesKey, jobId, priority)
        }
        ops.zadd(delayedKey, Number(processAt), jobId)
      }
      else if (mode === 'priority') {
        ops.zadd(prioritizedKey, rank(ops, sequenceKey, priority), jobId)
      }
      else if (mode === 'lifo') {
        ops.lpush(waitingKey, jobId)
      }
      else if (mode === 'wait') {
        ops.rpush(waitingKey, jobId)
      }
      else if (dependencies.length > 0) {
        ops.sadd(depWaitKey, jobId)
        ops.sadd(pendingDepsKey, ...dependencies)
      }

      return dropped === null ? [1] : [1, dropped]
    }

    case 'promoteAndClaim': {
      const [delayedKey, waitingKey, activeKey, pausedKey, leasesKey, prioritizedKey, delayedPrioritiesKey, sequenceKey, startsKey] = keys
      let maxCount = toFiniteNumber(args[0]) ?? 1
      const nowStr = args[1]
      const now = parseScoreBound(nowStr)
      const leaseToken = args[2]
      const promoteLimit = toFiniteNumber(args[3]) ?? 100

      if (promoteLimit > 0) {
        const due = ops.zrangebyscore(delayedKey, Number.NEGATIVE_INFINITY, now, { offset: 0, count: promoteLimit })
        for (const jid of due) {
          if (ops.zrem(delayedKey, jid) === 1) {
            const priority = toFiniteNumber(ops.hget(delayedPrioritiesKey, jid))
            if (priority !== null) {
              ops.hdel(delayedPrioritiesKey, jid)
              // Up to 0.1.12 this was the score itself
              ops.zadd(prioritizedKey, priority > 1_000_000 ? priority : rank(ops, sequenceKey, priority), jid)
            }
            else {
              ops.rpush(waitingKey, jid)
            }
          }
        }
      }

      if (ops.exists(pausedKey) === 1) {
        return []
      }
      const maxStarts = toFiniteNumber(args[4])
      const duration = Number(args[5])
      if (maxStarts !== null) {
        ops.zremrangebyscore(startsKey, Number.NEGATIVE_INFINITY, now - duration)
        maxCount = Math.min(maxCount, maxStarts - ops.zcard(startsKey))
      }

      const leaseValue = `${nowStr}:${leaseToken}`
      const claimed: string[] = []

      for (let i = 0; i < maxCount; i++) {
        let jobId: string | null = null
        const first = ops.zrange(prioritizedKey, 0, 0, true)
        if (first.length === 0 || Number(first[1]) >= NEGATIVE_PRIORITY_SCORE) {
          jobId = ops.lpop(waitingKey)
        }
        if (jobId === null && first.length > 0) {
          jobId = first[0]
          ops.zrem(prioritizedKey, jobId)
        }
        if (jobId === null) break
        ops.lpush(activeKey, jobId)
        ops.hset(leasesKey, jobId, leaseValue)
        claimed.push(jobId)
        if (maxStarts !== null) {
          ops.zadd(startsKey, now, `${jobId}:${leaseToken}`)
        }
      }
      if (maxStarts !== null && claimed.length > 0) {
        ops.pexpire(startsKey, duration)
      }

      return claimed
    }

    case 'heartbeat': {
      const [activeKey, leasesKey, jobKey] = keys
      const [jobId, nowStr, expectedToken] = args
      if (ops.exists(jobKey) === 0) {
        return 0
      }
      if (ops.hget(jobKey, 'cancelled') === '1') {
        return 2
      }
      const currentLease = parseLease(ops.hget(leasesKey, jobId))
      if (expectedToken !== '') {
        if (!currentLease || currentLease.token !== expectedToken) {
          return 0
        }
        ops.hset(leasesKey, jobId, `${nowStr}:${expectedToken}`)
      }
      else {
        if (!currentLease) {
          if (ops.lpos(activeKey, jobId) === null) {
            return 0
          }
        }
        else {
          ops.hset(leasesKey, jobId, `${nowStr}:${currentLease.token}`)
        }
      }
      ops.hset(jobKey, 'heartbeatAt', nowStr)
      return 1
    }

    case 'moveToCompleted': {
      const [activeKey, completedKey, jobKey, leasesKey, ...rest] = keys
      const idleKeys = rest.slice(0, 7)
      const outcomesKey = rest[7]
      const [jobId, nowStr, returnvalue, expectedToken, removeMode, wantEvictedStr] = args
      const wantEvicted = wantEvictedStr === '1'
      const currentLease = parseLease(ops.hget(leasesKey, jobId))

      if (expectedToken !== '') {
        if (!currentLease || currentLease.token !== expectedToken) {
          return wantEvicted ? [0] : 0
        }
        if (ops.exists(jobKey) === 0) {
          ops.lrem(activeKey, 0, jobId)
          ops.hdel(leasesKey, jobId)
          return wantEvicted ? [0] : 0
        }
        if (ops.lrem(activeKey, 0, jobId) === 0) {
          ops.hdel(leasesKey, jobId)
          return wantEvicted ? [0] : 0
        }
      }
      else {
        if (ops.exists(jobKey) === 0) {
          ops.lrem(activeKey, 0, jobId)
          ops.hdel(leasesKey, jobId)
          return wantEvicted ? [0] : 0
        }
        if (ops.lrem(activeKey, 0, jobId) === 0) leaveIdleState(ops, completedKey, idleKeys, jobId)
      }

      ops.hdel(leasesKey, jobId)
      ops.hdel(jobKey, 'failedReason', 'leaseToken')

      let cap: number | null = null
      if (removeMode.startsWith('cap:')) {
        cap = toFiniteNumber(removeMode.slice(4))
      }
      const isCapZero = cap !== null && cap === 0

      if (removeMode === '1' || isCapZero) {
        ops.del(jobKey)
        remember(ops, outcomesKey, nowStr, 'c:', [jobId])
        if (isCapZero) {
          const existing = ops.lrange(completedKey, 0, -1)
          ops.del(completedKey)
          remember(ops, outcomesKey, nowStr, 'c:', existing)
          if (wantEvicted) return [1, ...existing]
        }
        return wantEvicted ? [1] : 1
      }

      ops.hset(jobKey, 'finishedOn', nowStr, 'returnvalue', returnvalue)
      ops.lpush(completedKey, jobId)

      let evicted: string[] = []
      if (cap !== null && cap > 0) {
        evicted = ops.lrange(completedKey, cap, -1)
        if (evicted.length > 0) {
          ops.ltrim(completedKey, 0, cap - 1)
          remember(ops, outcomesKey, nowStr, 'c:', evicted)
        }
      }
      return wantEvicted ? [1, ...evicted] : 1
    }

    case 'moveToFailed': {
      const [activeKey, failedKey, jobKey, leasesKey, ...rest] = keys
      const idleKeys = rest.slice(0, 7)
      const outcomesKey = rest[7]
      const [jobId, nowStr, failedReason, stacktrace, expectedToken, removeMode, wantEvictedStr] = args
      const wantEvicted = wantEvictedStr === '1'
      const currentLease = parseLease(ops.hget(leasesKey, jobId))

      if (expectedToken !== '') {
        if (!currentLease || currentLease.token !== expectedToken) {
          return wantEvicted ? [0] : 0
        }
        if (ops.exists(jobKey) === 0) {
          ops.lrem(activeKey, 0, jobId)
          ops.hdel(leasesKey, jobId)
          return wantEvicted ? [0] : 0
        }
        if (ops.lrem(activeKey, 0, jobId) === 0) {
          ops.hdel(leasesKey, jobId)
          return wantEvicted ? [0] : 0
        }
      }
      else {
        if (ops.exists(jobKey) === 0) {
          ops.lrem(activeKey, 0, jobId)
          ops.hdel(leasesKey, jobId)
          return wantEvicted ? [0] : 0
        }
        if (ops.lrem(activeKey, 0, jobId) === 0) leaveIdleState(ops, failedKey, idleKeys, jobId)
      }

      ops.hdel(leasesKey, jobId)
      ops.hdel(jobKey, 'leaseToken')

      const attemptsMade = ops.hincrby(jobKey, 'attemptsMade', 1)

      let cap: number | null = null
      if (removeMode.startsWith('cap:')) {
        cap = toFiniteNumber(removeMode.slice(4))
      }
      const isCapZero = cap !== null && cap === 0

      if (removeMode === '1' || isCapZero) {
        ops.del(jobKey)
        remember(ops, outcomesKey, nowStr, 'f:', [jobId])
        if (isCapZero) {
          const existing = ops.lrange(failedKey, 0, -1)
          ops.del(failedKey)
          remember(ops, outcomesKey, nowStr, 'f:', existing)
          if (wantEvicted) return [attemptsMade, ...existing]
        }
        return wantEvicted ? [attemptsMade] : attemptsMade
      }

      ops.hset(jobKey, 'finishedOn', nowStr, 'failedReason', failedReason, 'stacktrace', stacktrace)
      ops.lpush(failedKey, jobId)

      let evicted: string[] = []
      if (cap !== null && cap > 0) {
        evicted = ops.lrange(failedKey, cap, -1)
        if (evicted.length > 0) {
          ops.ltrim(failedKey, 0, cap - 1)
          remember(ops, outcomesKey, nowStr, 'f:', evicted)
        }
      }
      return wantEvicted ? [attemptsMade, ...evicted] : attemptsMade
    }

    case 'moveToDelayedRetry': {
      const [activeKey, delayedKey, jobKey, leasesKey, delayedPrioritiesKey] = keys
      const [jobId, processAtStr, failedReason, stacktrace, expectedToken, preserveStr, priority] = args
      const preserveAttempt = preserveStr === '1'
      const currentLease = parseLease(ops.hget(leasesKey, jobId))

      if (expectedToken !== '') {
        if (!currentLease || currentLease.token !== expectedToken) {
          return 0
        }
        if (ops.exists(jobKey) === 0) {
          ops.lrem(activeKey, 0, jobId)
          ops.hdel(leasesKey, jobId)
          return 0
        }
        if (ops.lrem(activeKey, 0, jobId) === 0) {
          ops.hdel(leasesKey, jobId)
          return 0
        }
      }
      else {
        if (ops.exists(jobKey) === 0) {
          ops.lrem(activeKey, 0, jobId)
          ops.hdel(leasesKey, jobId)
          return 0
        }
        ops.lrem(activeKey, 0, jobId)
      }

      ops.hdel(leasesKey, jobId)
      ops.hdel(jobKey, 'finishedOn', 'processedOn', 'heartbeatAt', 'leaseToken')
      let attemptsMade = toFiniteNumber(ops.hget(jobKey, 'attemptsMade')) ?? 0
      if (!preserveAttempt) {
        attemptsMade = ops.hincrby(jobKey, 'attemptsMade', 1)
        ops.hset(jobKey, 'failedReason', failedReason, 'stacktrace', stacktrace)
      }
      if (priority) {
        ops.hset(delayedPrioritiesKey, jobId, priority)
      }
      ops.zadd(delayedKey, Number(processAtStr), jobId)
      return preserveAttempt ? Math.max(1, attemptsMade) : attemptsMade
    }

    case 'retryImmediate': {
      const [activeKey, waitingKey, jobKey, leasesKey, prioritizedKey, sequenceKey] = keys
      const [jobId, failedReason, stacktrace, expectedToken, preserveStr, priority] = args
      const preserveAttempt = preserveStr === '1'
      const currentLease = parseLease(ops.hget(leasesKey, jobId))

      if (expectedToken !== '') {
        if (!currentLease || currentLease.token !== expectedToken) {
          return 0
        }
        if (ops.exists(jobKey) === 0) {
          ops.lrem(activeKey, 0, jobId)
          ops.hdel(leasesKey, jobId)
          return 0
        }
        if (ops.lrem(activeKey, 0, jobId) === 0) {
          ops.hdel(leasesKey, jobId)
          return 0
        }
      }
      else {
        if (ops.exists(jobKey) === 0) {
          ops.lrem(activeKey, 0, jobId)
          ops.hdel(leasesKey, jobId)
          return 0
        }
        ops.lrem(activeKey, 0, jobId)
      }

      ops.hdel(leasesKey, jobId)
      ops.hdel(jobKey, 'finishedOn', 'processedOn', 'heartbeatAt', 'leaseToken')
      let attemptsMade = toFiniteNumber(ops.hget(jobKey, 'attemptsMade')) ?? 0
      if (!preserveAttempt) {
        attemptsMade = ops.hincrby(jobKey, 'attemptsMade', 1)
        ops.hset(jobKey, 'failedReason', failedReason, 'stacktrace', stacktrace)
      }
      ops.lrem(waitingKey, 0, jobId)
      if (priority) {
        ops.zadd(prioritizedKey, rank(ops, sequenceKey, priority), jobId)
      }
      else {
        ops.rpush(waitingKey, jobId)
      }
      return preserveAttempt ? Math.max(1, attemptsMade) : attemptsMade
    }

    case 'retryFailedJob': {
      const [failedKey, waitingKey, jobKey, prioritizedKey, sequenceKey] = keys
      const [jobId, priority, newData] = args
      if (ops.lrem(failedKey, 0, jobId) === 0) {
        return 0
      }
      if (ops.exists(jobKey) === 0) {
        return 0
      }
      ops.hdel(jobKey, 'finishedOn', 'failedReason', 'processedOn', 'heartbeatAt', 'leaseToken', 'cancelled', 'cancelReason', 'dependencyFailed', 'expiresAt')
      if (newData) {
        ops.hset(jobKey, 'data', newData)
      }
      ops.lrem(waitingKey, 0, jobId)
      if (priority) {
        ops.zadd(prioritizedKey, rank(ops, sequenceKey, priority), jobId)
      }
      else {
        ops.rpush(waitingKey, jobId)
      }
      return 1
    }

    case 'removeJob': {
      const [
        activeKey,
        waitingKey,
        completedKey,
        failedKey,
        pausedKey,
        delayedKey,
        depWaitKey,
        jobKey,
        dependentsKey,
        leasesKey,
        prioritizedKey,
        logsKey,
        pendingDepsKey,
        delayedPrioritiesKey,
        dedupKey,
        uniqueKey,
      ] = keys
      const [jobId, keepIfRunning] = args
      if (keepIfRunning === '1' && ops.hexists(leasesKey, jobId) === 1) {
        return 0
      }
      ops.lrem(activeKey, 0, jobId)
      ops.lrem(waitingKey, 0, jobId)
      ops.lrem(completedKey, 0, jobId)
      ops.lrem(failedKey, 0, jobId)
      ops.lrem(pausedKey, 0, jobId)
      ops.zrem(delayedKey, jobId)
      ops.srem(depWaitKey, jobId)
      ops.hdel(leasesKey, jobId)
      if (prioritizedKey) ops.zrem(prioritizedKey, jobId)
      if (delayedPrioritiesKey) ops.hdel(delayedPrioritiesKey, jobId)
      for (const heldKey of [dedupKey, uniqueKey]) {
        if (ops.get(heldKey) === jobId) ops.del(heldKey)
      }
      const dependents = ops.smembers(dependentsKey)
      const delKeys = [jobKey, dependentsKey]
      if (logsKey) delKeys.push(logsKey)
      if (pendingDepsKey) delKeys.push(pendingDepsKey)
      ops.del(...delKeys)
      return dependents
    }

    case 'advanceSchedule': {
      const [scheduleKey, schedulesKey] = keys
      const [scheduleId, currentJobId, nextJobId, nextRunAt] = args
      if (
        ops.hget(scheduleKey, 'active') !== '1'
        || ops.hget(scheduleKey, 'paused') === '1'
        || ops.hget(scheduleKey, 'lastJobId') !== currentJobId
      ) {
        return 0
      }
      if (nextJobId === '') {
        ops.del(scheduleKey)
        ops.srem(schedulesKey, scheduleId)
        return 1
      }
      ops.hincrby(scheduleKey, 'count', 1)
      ops.hset(scheduleKey, 'lastJobId', nextJobId, 'nextRunAt', nextRunAt)
      return 1
    }

    case 'discardJob': {
      const [jobKey, dependentsKey, logsKey, pendingDepsKey, delayedPrioritiesKey, dedupKey, uniqueKey] = keys
      const [jobId] = args
      ops.hdel(delayedPrioritiesKey, jobId)
      for (const heldKey of [dedupKey, uniqueKey]) {
        if (ops.get(heldKey) === jobId) ops.del(heldKey)
      }
      ops.del(dependentsKey, logsKey, pendingDepsKey)
      return ops.del(jobKey)
    }

    case 'bulkPauseJob': {
      const [waitingKey, delayedKey, pausedKey, jobKey, prioritizedKey, delayedPrioritiesKey] = keys
      const [jobId] = args
      if (ops.exists(jobKey) === 0) {
        return 0
      }
      const fromWaiting = ops.lrem(waitingKey, 0, jobId)
      const delayScore = ops.zscore(delayedKey, jobId)
      const fromDelayed = ops.zrem(delayedKey, jobId)
      const prioScore = prioritizedKey ? ops.zscore(prioritizedKey, jobId) : null
      const fromPrioritized = prioritizedKey ? ops.zrem(prioritizedKey, jobId) : 0
      if (fromWaiting > 0 || fromDelayed > 0 || fromPrioritized > 0) {
        if (delayScore !== null) {
          ops.hset(jobKey, 'pausedDelayScore', delayScore)
          const priority = ops.hget(delayedPrioritiesKey, jobId)
          if (priority !== null) {
            ops.hset(jobKey, 'pausedPriority', priority)
            ops.hdel(delayedPrioritiesKey, jobId)
          }
        }
        if (prioScore !== null) {
          ops.hset(jobKey, 'pausedPriorityScore', prioScore)
        }
        ops.hset(jobKey, 'status', 'paused')
        ops.rpush(pausedKey, jobId)
        return 1
      }
      return 0
    }

    case 'bulkResumeJob': {
      const [pausedKey, waitingKey, delayedKey, jobKey, prioritizedKey, delayedPrioritiesKey] = keys
      const [jobId, nowStr] = args
      if (ops.lrem(pausedKey, 0, jobId) === 0) {
        return 0
      }
      if (ops.exists(jobKey) === 0) {
        return 0
      }
      const delayScore = toFiniteNumber(ops.hget(jobKey, 'pausedDelayScore'))
      const prioScore = toFiniteNumber(ops.hget(jobKey, 'pausedPriorityScore'))
      const priority = ops.hget(jobKey, 'pausedPriority')
      ops.hdel(jobKey, 'pausedDelayScore', 'pausedPriorityScore', 'pausedPriority', 'status')
      if (delayScore !== null && (priority !== null || delayScore > Number(nowStr))) {
        if (priority !== null) {
          ops.hset(delayedPrioritiesKey, jobId, priority)
        }
        ops.zadd(delayedKey, delayScore, jobId)
      }
      else if (prioScore !== null && prioritizedKey) {
        ops.zadd(prioritizedKey, prioScore, jobId)
      }
      else {
        ops.rpush(waitingKey, jobId)
      }
      return 1
    }

    case 'resolveDependency': {
      const [jobKey, pendingDepsKey, depWaitKey, waitingKey, delayedKey, prioritizedKey, delayedPrioritiesKey, sequenceKey] = keys
      const [jobId, dependency, failure, processAtStr, lifo, priority] = args
      if (ops.sismember(depWaitKey, jobId) === 0) return -1
      if (ops.exists(jobKey) === 0) {
        ops.srem(depWaitKey, jobId)
        ops.del(pendingDepsKey)
        return -1
      }

      let processAt = Number(processAtStr)
      if (failure !== '') {
        ops.hset(jobKey, 'dependencyFailed', failure)
        ops.del(pendingDepsKey)
        processAt = 0
      }
      else {
        ops.srem(pendingDepsKey, dependency)
        const remaining = ops.scard(pendingDepsKey)
        if (remaining > 0) return remaining
      }

      ops.srem(depWaitKey, jobId)
      if (processAt > 0) {
        if (priority !== '') ops.hset(delayedPrioritiesKey, jobId, priority)
        ops.zadd(delayedKey, processAt, jobId)
      }
      else if (priority !== '') {
        ops.zadd(prioritizedKey, rank(ops, sequenceKey, priority), jobId)
      }
      else if (lifo === '1') {
        ops.lpush(waitingKey, jobId)
      }
      else {
        ops.rpush(waitingKey, jobId)
      }
      return 0
    }

    case 'stalledRecover': {
      const [activeKey, waitingKey, failedKey, jobKey, leasesKey, prioritizedKey, logsKey, sequenceKey, outcomesKey] = keys
      const [jobId, cutoffStr, maxStalledStr, nowStr, failReason, removeMode = '0', priority, wantEvictedStr] = args
      const wantEvicted = wantEvictedStr === '1'
      const cutoff = Number(cutoffStr)
      const maxStalled = toFiniteNumber(maxStalledStr) ?? 3

      if (ops.exists(jobKey) === 0) {
        ops.lrem(activeKey, 0, jobId)
        ops.hdel(leasesKey, jobId)
        return wantEvicted ? [0] : 0
      }

      const leaseParsed = parseLease(ops.hget(leasesKey, jobId))
      const hbTs = toFiniteNumber(ops.hget(jobKey, 'heartbeatAt'))
      const procTs = toFiniteNumber(ops.hget(jobKey, 'processedOn'))
      let seen = hbTs
      if (leaseParsed?.ts !== null && leaseParsed?.ts !== undefined && (seen === null || leaseParsed.ts > seen)) {
        seen = leaseParsed.ts
      }
      if (seen === null) {
        seen = procTs
      }

      if (seen !== null && seen > cutoff) {
        return wantEvicted ? [0] : 0
      }

      if (ops.lrem(activeKey, 0, jobId) === 0) {
        return wantEvicted ? [0] : 0
      }

      ops.hdel(leasesKey, jobId)
      ops.hdel(jobKey, 'leaseToken', 'heartbeatAt', 'processedOn')

      const stalledCount = toFiniteNumber(ops.hget(jobKey, 'stalledCount')) ?? 0
      if (stalledCount < maxStalled) {
        ops.hincrby(jobKey, 'stalledCount', 1)
        ops.hincrby(jobKey, 'attemptsMade', 1)
        if (priority) {
          ops.zadd(prioritizedKey, rank(ops, sequenceKey, priority), jobId)
        }
        else {
          ops.rpush(waitingKey, jobId)
        }
        return wantEvicted ? [1] : 1
      }

      ops.hincrby(jobKey, 'stalledCount', 1)
      ops.hincrby(jobKey, 'attemptsMade', 1)

      let cap: number | null = null
      if (removeMode.startsWith('cap:')) {
        cap = toFiniteNumber(removeMode.slice(4))
      }
      const isCapZero = cap !== null && cap === 0

      if (removeMode === '1' || isCapZero) {
        ops.del(jobKey, logsKey)
        remember(ops, outcomesKey, nowStr, 'f:', [jobId])
        if (isCapZero) {
          const existing = ops.lrange(failedKey, 0, -1)
          ops.del(failedKey)
          remember(ops, outcomesKey, nowStr, 'f:', existing)
          if (wantEvicted) return [2, ...existing]
        }
        return wantEvicted ? [2] : 2
      }

      ops.hset(jobKey, 'finishedOn', nowStr, 'failedReason', failReason)
      ops.lrem(failedKey, 0, jobId)
      ops.lpush(failedKey, jobId)

      let evicted: string[] = []
      if (cap !== null && cap > 0) {
        evicted = ops.lrange(failedKey, cap, -1)
        if (evicted.length > 0) {
          ops.ltrim(failedKey, 0, cap - 1)
          remember(ops, outcomesKey, nowStr, 'f:', evicted)
        }
      }
      return wantEvicted ? [2, ...evicted] : 2
    }

    case 'lockRelease': {
      if (ops.get(keys[0]) === args[0]) {
        return ops.del(keys[0])
      }
      return 0
    }

    case 'lockExtend': {
      if (ops.get(keys[0]) === args[0]) {
        const ttl = Math.floor(Number(args[1]) || 0)
        if (ttl <= 0) return 0
        return ops.pexpire(keys[0], ttl)
      }
      return 0
    }

    case 'leaderHeartbeat': {
      const current = ops.get(keys[0])
      if (!current || !current.startsWith(args[0])) {
        return 0
      }
      const ttl = Math.max(1, Math.floor(Number(args[2]) || 1000))
      ops.set(keys[0], args[1], { px: ttl })
      return 1
    }

    case 'leaderStepDown': {
      const current = ops.get(keys[0])
      if (current && current.startsWith(args[0])) {
        return ops.del(keys[0])
      }
      return 0
    }

    case 'middlewareRateLimit': {
      const max = Number(args[0])
      const ttl = Number(args[1])
      const current = Number(ops.get(keys[0]) ?? 0)
      if (current >= max) {
        return [0, current, Math.max(0, ops.pttl(keys[0]))]
      }
      const nextVal = ops.incr(keys[0])
      if (nextVal === 1 && ttl > 0) {
        ops.expire(keys[0], Math.ceil(ttl))
      }
      return [1, nextVal, Math.max(0, ops.pttl(keys[0]))]
    }

    case 'batchClaim': {
      const [now, token, deadAfter] = args
      const status = ops.hget(keys[0], 'status')
      if (status === 'active') {
        const seen = toFiniteNumber(ops.hget(keys[0], 'heartbeatAt') ?? ops.hget(keys[0], 'processingAt')) ?? 0
        if (Number(now) - seen < Number(deadAfter)) return 0
      }
      else if (status !== 'waiting') {
        return 0
      }
      ops.hset(keys[0], 'status', 'active', 'processingAt', now, 'heartbeatAt', now, 'token', token)
      return 1
    }

    case 'batchHeartbeat': {
      const [now, token] = args
      const status = ops.hget(keys[0], 'status')
      if (status === null) return 'gone'
      if (status === 'active') {
        if (ops.hget(keys[0], 'token') !== token) return 'lost'
        ops.hset(keys[0], 'heartbeatAt', now)
      }
      return status
    }

    case 'batchFinish': {
      const [next, now, token, error] = args
      const status = ops.hget(keys[0], 'status')
      if (status === null) return 'gone'
      if (status !== 'waiting' && status !== 'active') return status
      if (token !== '' && ops.hget(keys[0], 'token') !== token) return 'lost'
      ops.hset(keys[0], 'status', next, 'finishedAt', now)
      if (next === 'completed') ops.hset(keys[0], 'progress', '100')
      if (error !== '') ops.hset(keys[0], 'error', error)
      return next
    }

    case 'dlqClearBatch': {
      const count = toFiniteNumber(args[0]) ?? 100
      if (count <= 0) return []
      const items = ops.lrange(keys[0], 0, count - 1)
      if (items.length > 0) {
        ops.ltrim(keys[0], items.length, -1)
      }
      return items
    }

    case 'groupRemoveQueue': {
      ops.srem(keys[0], args[0])
      const remaining = ops.scard(keys[0])
      if (remaining === 0) {
        ops.del(keys[0], keys[1])
        ops.srem(keys[2], args[1])
      }
      return remaining
    }

    case 'startJob': {
      const [jobKey, activeKey, leasesKey] = keys
      const [jobId, leaseToken, claimedAt] = args
      if (ops.exists(jobKey) === 0) {
        ops.lrem(activeKey, 0, jobId)
        ops.hdel(leasesKey, jobId)
        return null
      }
      const leaseVal = ops.hget(leasesKey, jobId)
      if (leaseVal) {
        const parsed = parseLease(leaseVal)
        if (parsed && parsed.token !== leaseToken) {
          return 'LEASE_LOST'
        }
      }
      if (ops.hget(jobKey, 'cancelled') === '1') {
        return 'CANCELLED'
      }
      if (ops.hexists(jobKey, 'dependencyFailed') === 1) {
        return 'DEPENDENCY_FAILED'
      }
      const expiresAt = toFiniteNumber(ops.hget(jobKey, 'expiresAt'))
      const claimedNum = toFiniteNumber(claimedAt) ?? Date.now()
      if (expiresAt !== null && expiresAt > 0 && claimedNum > expiresAt) {
        return 'EXPIRED'
      }
      ops.hset(jobKey, 'processedOn', claimedAt, 'heartbeatAt', claimedAt, 'leaseToken', leaseToken)
      return ops.hgetall(jobKey)
    }

    case 'drainBatch': {
      const [waitingKey, prioritizedKey, delayedKey] = keys
      const rawLimit = toFiniteNumber(args[0])
      const limit = rawLimit && rawLimit > 0 ? Math.floor(rawLimit) : 200
      const includeDelayed = args[1] === '1'
      const popped: string[] = []

      const w = ops.lrange(waitingKey, 0, limit - 1)
      if (w.length > 0) {
        ops.ltrim(waitingKey, w.length, -1)
        popped.push(...w)
      }

      let rem = limit - popped.length
      if (rem > 0) {
        const p = ops.zrange(prioritizedKey, 0, rem - 1)
        if (p.length > 0) {
          ops.zrem(prioritizedKey, ...p)
          popped.push(...p)
        }
      }

      rem = limit - popped.length
      if (includeDelayed && rem > 0) {
        const d = ops.zrange(delayedKey, 0, rem - 1)
        if (d.length > 0) {
          ops.zrem(delayedKey, ...d)
          popped.push(...d)
        }
      }

      return popped
    }

    case 'updatePriority': {
      const [prioritizedKey, jobKey, waitingKey, delayedKey, delayedPrioritiesKey, depWaitKey, sequenceKey] = keys
      const [jobId, priority, newPriority, updatedOptsJson] = args
      if (ops.exists(jobKey) === 0) return 0
      if (ops.zrem(prioritizedKey, jobId) === 1 || ops.lrem(waitingKey, 0, jobId) > 0) {
        if (priority) {
          ops.zadd(prioritizedKey, rank(ops, sequenceKey, priority), jobId)
        }
        else {
          ops.rpush(waitingKey, jobId)
        }
      }
      else if (ops.zscore(delayedKey, jobId) !== null) {
        if (priority) {
          ops.hset(delayedPrioritiesKey, jobId, priority)
        }
        else {
          ops.hdel(delayedPrioritiesKey, jobId)
        }
      }
      else if (ops.sismember(depWaitKey, jobId) === 0) {
        return 0
      }
      ops.hset(jobKey, 'opts', updatedOptsJson, 'priority', newPriority)
      return 1
    }

    case 'lockAcquireWithFence': {
      const [lockKey, fenceKey] = keys
      const [token, durationStr, fenceTtlStr, nowStr] = args
      const ttl = Math.max(1, Math.floor(Number(durationStr) || 1000))
      const acquired = ops.set(lockKey, token, { nx: true, px: ttl })
      if (!acquired) return 0
      const fence = Math.max((Number(ops.get(fenceKey)) || 0) + 1, Number(nowStr))
      ops.set(fenceKey, String(fence), { px: Number(fenceTtlStr) })
      return fence
    }

    case 'jobUpdateField': {
      const [jobKey] = keys
      const [field, value] = args
      if (ops.exists(jobKey) === 0) return 0
      ops.hset(jobKey, field, value)
      return 1
    }

    case 'jobLog': {
      const [jobKey, logsKey] = keys
      const [entry, maxLogsStr] = args
      if (ops.exists(jobKey) === 0) return 0
      ops.rpush(logsKey, entry)
      const maxLogs = Math.floor(Number(maxLogsStr) || 0)
      if (maxLogs > 0) {
        ops.ltrim(logsKey, -maxLogs, -1)
      }
      return 1
    }

    case 'jobGetState': {
      const [activeKey, waitingKey, prioritizedKey, delayedKey, pausedKey, depWaitKey, completedKey, failedKey] = keys
      const [id] = args
      if (ops.lpos(activeKey, id) !== null) return 'active'
      if (ops.lpos(waitingKey, id) !== null || ops.zscore(prioritizedKey, id) !== null) return 'waiting'
      if (ops.zscore(delayedKey, id) !== null) return 'delayed'
      if (ops.lpos(pausedKey, id) !== null) return 'paused'
      if (ops.sismember(depWaitKey, id) === 1) return 'blocked'
      if (ops.lpos(completedKey, id) !== null) return 'completed'
      if (ops.lpos(failedKey, id) !== null) return 'failed'
      return 'unknown'
    }

    case 'busBatchRecordOutcome': {
      const [batchKey, failedSetKey, pendingQueueKey, recordedSetKey, dueSetKey] = keys
      const [jobId, failedFlag, nowStr, batchId] = args
      if (ops.exists(batchKey) === 0) return [-1]
      if (ops.sadd(recordedSetKey, jobId) === 0) return [0]
      const failed = failedFlag === '1'
      if (failed) ops.sadd(failedSetKey, jobId)
      const ttl = ops.pttl(batchKey)
      if (ttl > 0) {
        ops.pexpire(recordedSetKey, ttl)
        ops.pexpire(failedSetKey, ttl)
      }

      const processedJobs = ops.hincrby(batchKey, 'processedJobs', 1)
      const failedJobs = ops.hincrby(batchKey, 'failedJobs', failed ? 1 : 0)
      if (ops.hexists(batchKey, 'finishedAt') === 1) return [1]

      const totalJobs = toFiniteNumber(ops.hget(batchKey, 'totalJobs')) ?? 0
      const allowFailures = ops.hget(batchKey, 'allowFailures') === '1'
      const allowedFailures = toFiniteNumber(ops.hget(batchKey, 'allowedFailures'))
      if (failed && (!allowFailures || (allowedFailures !== null && failedJobs > allowedFailures))) {
        ops.hset(batchKey, 'status', 'cancelled', 'cancelledAt', nowStr, 'finishedAt', nowStr)
        ops.del(pendingQueueKey)
        return [1]
      }
      if (processedJobs >= totalJobs) {
        ops.hset(batchKey, 'status', 'completed', 'finishedAt', nowStr)
        ops.del(pendingQueueKey)
        return [1]
      }

      ops.hset(batchKey, 'status', 'active')
      const index = processedJobs - 1
      const [nextJob] = ops.lrange(pendingQueueKey, index, index)
      if (nextJob === undefined) return [1]
      ops.sadd(dueSetKey, `${batchId}:${index}`)
      return [1, nextJob, index]
    }

    case 'busBatchCancel': {
      const [batchKey, pendingQueueKey] = keys
      const [nowStr] = args
      if (ops.exists(batchKey) === 0 || ops.hexists(batchKey, 'finishedAt') === 1) return 0
      ops.hset(batchKey, 'status', 'cancelled', 'cancelledAt', nowStr, 'finishedAt', nowStr)
      ops.del(pendingQueueKey)
      return 1
    }

    case 'dlqPushWithCap': {
      const [listKey] = keys
      const [jobId, capStr] = args
      const cap = Math.floor(Number(capStr) || 0)
      ops.lrem(listKey, 0, jobId)
      ops.lpush(listKey, jobId)
      if (cap > 0) {
        const evicted = ops.lrange(listKey, cap, -1)
        if (evicted.length > 0) {
          ops.ltrim(listKey, 0, cap - 1)
          return evicted
        }
      }
      return []
    }

    case 'adoptLegacyPause': {
      const [pausedKey, pauseFlagKey] = keys
      if (ops.type(pausedKey) !== 'string') return 0
      ops.del(pausedKey)
      ops.set(pauseFlagKey, '1')
      return 1
    }
  }
}
