import type { ScriptName } from '../commands/scripts'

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

    case 'addJob': {
      const [jobKey, waitingKey, delayedKey, prioritizedKey, delayedPrioritiesKey, dedupKey] = keys
      const [jobId, mode, scoreStr, promotedScore, dedupTtlStr, extend, maxSizeStr, policy] = args
      if (ops.exists(jobKey) === 1) {
        return [0]
      }
      const score = toFiniteNumber(scoreStr) ?? 0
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

      ops.hset(jobKey, ...args.slice(8))

      if (mode === 'delay') {
        if (promotedScore !== '') {
          ops.hset(delayedPrioritiesKey, jobId, promotedScore)
        }
        ops.zadd(delayedKey, score, jobId)
      }
      else if (mode === 'priority') {
        ops.zadd(prioritizedKey, score, jobId)
      }
      else if (mode === 'lifo') {
        ops.lpush(waitingKey, jobId)
      }
      else if (mode === 'wait') {
        ops.rpush(waitingKey, jobId)
      }

      return dropped === null ? [1] : [1, dropped]
    }

    case 'claimJobs': {
      if (ops.exists(keys[2]) === 1) {
        return []
      }
      const maxCount = toFiniteNumber(args[0]) ?? 1
      if (maxCount <= 0) return []
      const leaseValue = `${args[1]}:${args[2]}`
      const claimed: string[] = []
      for (let i = 0; i < maxCount; i++) {
        const jobId = ops.lpop(keys[0])
        if (jobId === null) break
        ops.lpush(keys[1], jobId)
        ops.hset(keys[3], jobId, leaseValue)
        claimed.push(jobId)
      }
      return claimed
    }

    case 'promoteDelayed': {
      const [delayedKey, waitingKey, prioritizedKey, delayedPrioritiesKey] = keys
      const now = parseScoreBound(args[0])
      const limit = toFiniteNumber(args[1]) ?? 100
      if (limit <= 0) return []
      const jobs = ops.zrangebyscore(delayedKey, Number.NEGATIVE_INFINITY, now, { offset: 0, count: limit })
      const promoted: string[] = []
      for (const jobId of jobs) {
        if (ops.zrem(delayedKey, jobId) === 1) {
          const pScore = delayedPrioritiesKey ? ops.hget(delayedPrioritiesKey, jobId) : null
          if (pScore !== null && prioritizedKey) {
            ops.hdel(delayedPrioritiesKey, jobId)
            ops.zadd(prioritizedKey, Number(pScore), jobId)
          }
          else {
            ops.rpush(waitingKey, jobId)
          }
          promoted.push(jobId)
        }
      }
      return promoted
    }

    case 'promoteAndClaim': {
      const [delayedKey, waitingKey, activeKey, pausedKey, leasesKey, prioritizedKey, delayedPrioritiesKey] = keys
      const maxCount = toFiniteNumber(args[0]) ?? 1
      const nowStr = args[1]
      const now = parseScoreBound(nowStr)
      const leaseToken = args[2]
      const promoteLimit = toFiniteNumber(args[3]) ?? 100

      if (promoteLimit > 0) {
        const due = ops.zrangebyscore(delayedKey, Number.NEGATIVE_INFINITY, now, { offset: 0, count: promoteLimit })
        for (const jid of due) {
          if (ops.zrem(delayedKey, jid) === 1) {
            const pScore = delayedPrioritiesKey ? ops.hget(delayedPrioritiesKey, jid) : null
            if (pScore !== null && prioritizedKey) {
              ops.hdel(delayedPrioritiesKey, jid)
              ops.zadd(prioritizedKey, Number(pScore), jid)
            }
            else {
              ops.rpush(waitingKey, jid)
            }
          }
        }
      }

      if (ops.exists(pausedKey) === 1 || maxCount <= 0) {
        return []
      }

      const leaseValue = `${nowStr}:${leaseToken}`
      const claimed: string[] = []

      for (let i = 0; i < maxCount; i++) {
        let jobId: string | null = null
        const pz = ops.zrange(prioritizedKey, 0, 0)
        if (pz.length > 0 && ops.zrem(prioritizedKey, pz[0]) === 1) {
          jobId = pz[0]
        }
        if (jobId === null) {
          jobId = ops.lpop(waitingKey)
        }
        if (jobId === null) break
        ops.lpush(activeKey, jobId)
        ops.hset(leasesKey, jobId, leaseValue)
        claimed.push(jobId)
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
      const [activeKey, completedKey, jobKey, leasesKey, ...idleKeys] = keys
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
        if (isCapZero) {
          const existing = ops.lrange(completedKey, 0, -1)
          ops.del(completedKey)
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
        }
      }
      return wantEvicted ? [1, ...evicted] : 1
    }

    case 'moveToFailed': {
      const [activeKey, failedKey, jobKey, leasesKey, ...idleKeys] = keys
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
        if (isCapZero) {
          const existing = ops.lrange(failedKey, 0, -1)
          ops.del(failedKey)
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
        }
      }
      return wantEvicted ? [attemptsMade, ...evicted] : attemptsMade
    }

    case 'moveToDelayedRetry': {
      const [activeKey, delayedKey, jobKey, leasesKey, delayedPrioritiesKey] = keys
      const [jobId, processAtStr, failedReason, stacktrace, expectedToken, preserveStr, priorityScore] = args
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
      if (priorityScore && priorityScore !== '' && delayedPrioritiesKey) {
        ops.hset(delayedPrioritiesKey, jobId, priorityScore)
      }
      ops.zadd(delayedKey, Number(processAtStr), jobId)
      return preserveAttempt ? Math.max(1, attemptsMade) : attemptsMade
    }

    case 'retryImmediate': {
      const [activeKey, waitingKey, jobKey, leasesKey, prioritizedKey] = keys
      const [jobId, failedReason, stacktrace, expectedToken, preserveStr, priorityScore] = args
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
      if (priorityScore && priorityScore !== '' && prioritizedKey) {
        ops.zadd(prioritizedKey, Number(priorityScore), jobId)
      }
      else {
        ops.rpush(waitingKey, jobId)
      }
      return preserveAttempt ? Math.max(1, attemptsMade) : attemptsMade
    }

    case 'retryFailedJob': {
      const [failedKey, waitingKey, jobKey, prioritizedKey] = keys
      const [jobId, priorityScore, newData] = args
      if (ops.lrem(failedKey, 0, jobId) === 0) {
        return 0
      }
      if (ops.exists(jobKey) === 0) {
        return 0
      }
      ops.hdel(jobKey, 'finishedOn', 'failedReason', 'processedOn', 'heartbeatAt', 'leaseToken', 'cancelled', 'cancelReason', 'expiresAt')
      if (newData) {
        ops.hset(jobKey, 'data', newData)
      }
      ops.lrem(waitingKey, 0, jobId)
      if (priorityScore && priorityScore !== '' && prioritizedKey) {
        ops.zadd(prioritizedKey, Number(priorityScore), jobId)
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
      const [waitingKey, delayedKey, pausedKey, jobKey, prioritizedKey] = keys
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
      const [pausedKey, waitingKey, delayedKey, jobKey, prioritizedKey] = keys
      const [jobId, nowStr] = args
      if (ops.lrem(pausedKey, 0, jobId) === 0) {
        return 0
      }
      if (ops.exists(jobKey) === 0) {
        return 0
      }
      const delayScore = toFiniteNumber(ops.hget(jobKey, 'pausedDelayScore'))
      const prioScore = toFiniteNumber(ops.hget(jobKey, 'pausedPriorityScore'))
      ops.hdel(jobKey, 'pausedDelayScore', 'pausedPriorityScore', 'status')
      if (delayScore !== null && delayScore > Number(nowStr)) {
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

    case 'unblockDependent': {
      const [depWaitKey, waitingKey, delayedKey, prioritizedKey, delayedPrioritiesKey] = keys
      const [depJobId, processAtStr, lifo, priorityScore] = args
      if (ops.srem(depWaitKey, depJobId) === 0) {
        return 0
      }
      const processAt = toFiniteNumber(processAtStr) ?? 0
      if (processAt > 0) {
        if (priorityScore && priorityScore !== '' && delayedPrioritiesKey) {
          ops.hset(delayedPrioritiesKey, depJobId, priorityScore)
        }
        ops.zadd(delayedKey, processAt, depJobId)
      }
      else if (priorityScore && priorityScore !== '' && prioritizedKey) {
        ops.zadd(prioritizedKey, Number(priorityScore), depJobId)
      }
      else if (lifo === '1') {
        ops.lpush(waitingKey, depJobId)
      }
      else {
        ops.rpush(waitingKey, depJobId)
      }
      return 1
    }

    case 'stalledRecover': {
      const [activeKey, waitingKey, failedKey, jobKey, leasesKey, prioritizedKey, logsKey] = keys
      const [jobId, cutoffStr, maxStalledStr, nowStr, failReason, removeMode = '0', priorityScore, wantEvictedStr] = args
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
        if (priorityScore && priorityScore !== '' && prioritizedKey) {
          ops.zadd(prioritizedKey, Number(priorityScore), jobId)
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
        if (logsKey) ops.del(jobKey, logsKey)
        else ops.del(jobKey)
        if (isCapZero) {
          const existing = ops.lrange(failedKey, 0, -1)
          ops.del(failedKey)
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
        return [0, current]
      }
      const nextVal = ops.incr(keys[0])
      if (nextVal === 1 && ttl > 0) {
        ops.expire(keys[0], Math.ceil(ttl))
      }
      return [1, nextVal]
    }

    case 'batchClaim': {
      if (ops.exists(keys[0]) === 0) {
        return 0
      }
      if (ops.hget(keys[0], 'status') !== 'waiting') {
        return 0
      }
      ops.hset(keys[0], 'status', 'active', 'processingAt', args[0])
      return 1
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
      const [prioritizedKey, jobKey] = keys
      const [jobId, nextScore, newPriority, updatedOptsJson] = args
      if (ops.exists(jobKey) === 0) return 0
      if (ops.zscore(prioritizedKey, jobId) === null) return 0
      ops.zadd(prioritizedKey, Number(nextScore), jobId)
      ops.hset(jobKey, 'opts', updatedOptsJson, 'priority', newPriority)
      return 1
    }

    case 'lockAcquireWithFence': {
      const [lockKey, fenceKey] = keys
      const [token, durationStr, fenceTtlStr] = args
      const ttl = Math.max(1, Math.floor(Number(durationStr) || 1000))
      const acquired = ops.set(lockKey, token, { nx: true, px: ttl })
      if (!acquired) return 0
      const fence = ops.incr(fenceKey)
      const fenceTtl = Math.floor(Number(fenceTtlStr) || 0)
      if (fenceTtl > 0) {
        ops.pexpire(fenceKey, fenceTtl)
      }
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
      if (ops.sismember(depWaitKey, id) === 1) return 'dependency-wait'
      if (ops.lpos(completedKey, id) !== null) return 'completed'
      if (ops.lpos(failedKey, id) !== null) return 'failed'
      return 'unknown'
    }

    case 'busBatchRecordOutcome': {
      const [batchKey, failedSetKey, pendingQueueKey, recordedSetKey] = keys
      const [jobId, failedFlag, nowStr] = args
      if (ops.exists(batchKey) === 0) return [0]
      if (ops.sadd(recordedSetKey, jobId) === 0) return [0]

      const isFailed = failedFlag === '1'
      const processedJobs = ops.hincrby(batchKey, 'processedJobs', 1)
      let failedJobs = toFiniteNumber(ops.hget(batchKey, 'failedJobs')) ?? 0
      if (isFailed) {
        failedJobs = ops.hincrby(batchKey, 'failedJobs', 1)
        ops.sadd(failedSetKey, jobId)
      }

      const totalJobs = toFiniteNumber(ops.hget(batchKey, 'totalJobs')) ?? 0
      const allowFailures = ops.hget(batchKey, 'allowFailures') === '1'
      const allowedFailures = toFiniteNumber(ops.hget(batchKey, 'allowedFailures'))
      let status = ops.hget(batchKey, 'status') || 'waiting'
      let finishedAt = ops.hget(batchKey, 'finishedAt') || ''

      const exceeded = isFailed && (!allowFailures || (allowedFailures !== null && failedJobs > allowedFailures))
      if (exceeded && status !== 'cancelled') {
        status = 'cancelled'
        finishedAt = nowStr
        ops.hset(batchKey, 'status', 'cancelled', 'cancelledAt', nowStr, 'finishedAt', nowStr, 'progress', '100')
        ops.del(pendingQueueKey)
      }
      else if (processedJobs >= totalJobs) {
        if (status !== 'cancelled') {
          status = (failedJobs > 0 && !allowFailures) ? 'failed' : 'completed'
        }
        if (finishedAt === '') finishedAt = nowStr
        ops.hset(batchKey, 'status', status, 'finishedAt', finishedAt, 'progress', '100')
        ops.del(pendingQueueKey)
      }
      else {
        const pct = totalJobs > 0 ? Math.floor((processedJobs * 100) / totalJobs) : 100
        if (status === 'waiting') status = 'active'
        ops.hset(batchKey, 'status', status, 'progress', String(pct))
      }

      let nextSpec = ''
      if (status !== 'cancelled' && finishedAt === '') {
        const popped = ops.lpop(pendingQueueKey)
        if (popped !== null) nextSpec = popped
      }

      return [1, processedJobs, failedJobs, totalJobs, status, finishedAt, nextSpec]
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
