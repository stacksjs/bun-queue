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
  incr: (key: string) => number
  expire: (key: string, seconds: number) => number
  pexpire: (key: string, ms: number) => number
  hget: (key: string, field: string) => string | null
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
  sadd: (key: string, ...members: string[]) => number
  srem: (key: string, ...members: string[]) => number
  smembers: (key: string) => string[]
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

function toFiniteNumber(raw: string | null): number | null {
  if (raw === null || raw === '') return null
  const n = Number(raw)
  return Number.isFinite(n) ? n : null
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
          ops.pexpire(rateLimitKey, duration)
        }
        tokenCount += 1
        if (timeToReset === 0) {
          timeToReset = duration
        }
      }

      const remaining = Math.max(0, max - tokenCount)
      return [limited, remaining, timeToReset]
    }

    case 'claimJobs': {
      if (ops.exists(keys[2]) === 1) {
        return []
      }
      const maxCount = Number(args[0]) || 1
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
      const now = parseScoreBound(args[0])
      const limit = Number(args[1]) || 100
      const jobs = ops.zrangebyscore(keys[0], Number.NEGATIVE_INFINITY, now, { offset: 0, count: limit })
      const promoted: string[] = []
      for (const jobId of jobs) {
        if (ops.zrem(keys[0], jobId) === 1) {
          ops.rpush(keys[1], jobId)
          promoted.push(jobId)
        }
      }
      return promoted
    }

    case 'heartbeat': {
      const [activeKey, leasesKey, jobKey] = keys
      const [jobId, nowStr, expectedToken] = args
      if (ops.lpos(activeKey, jobId) === null) {
        return 0
      }
      const currentLease = parseLease(ops.hget(leasesKey, jobId))
      if (expectedToken !== '' && currentLease) {
        if (currentLease.token !== expectedToken) {
          return 0
        }
        ops.hset(leasesKey, jobId, `${nowStr}:${expectedToken}`)
      }
      else if (currentLease) {
        ops.hset(leasesKey, jobId, `${nowStr}:${currentLease.token}`)
      }
      ops.hset(jobKey, 'heartbeatAt', nowStr)
      return 1
    }

    case 'moveToCompleted': {
      const [activeKey, completedKey, jobKey, leasesKey] = keys
      const [jobId, nowStr, returnvalue, expectedToken, removeMode] = args
      const currentLease = parseLease(ops.hget(leasesKey, jobId))

      if (expectedToken !== '') {
        if (currentLease && currentLease.token !== expectedToken) {
          return 0
        }
        if (ops.lrem(activeKey, 0, jobId) === 0) {
          return 0
        }
      }
      else {
        ops.lrem(activeKey, 0, jobId)
      }

      ops.hdel(leasesKey, jobId)
      ops.hdel(jobKey, 'failedReason', 'leaseToken')

      if (removeMode === '1') {
        ops.del(jobKey)
        return 1
      }

      ops.hset(jobKey, 'finishedOn', nowStr, 'returnvalue', returnvalue)
      ops.lrem(completedKey, 0, jobId)
      ops.lpush(completedKey, jobId)

      if (removeMode.startsWith('cap:')) {
        const cap = Number(removeMode.slice(4))
        if (Number.isFinite(cap) && cap >= 0) {
          if (cap === 0) {
            ops.del(completedKey)
          }
          else {
            ops.ltrim(completedKey, 0, cap - 1)
          }
        }
      }
      return 1
    }

    case 'moveToFailed': {
      const [activeKey, failedKey, jobKey, leasesKey] = keys
      const [jobId, nowStr, failedReason, stacktrace, expectedToken, removeMode] = args
      const currentLease = parseLease(ops.hget(leasesKey, jobId))

      if (expectedToken !== '') {
        if (currentLease && currentLease.token !== expectedToken) {
          return 0
        }
        if (ops.lrem(activeKey, 0, jobId) === 0) {
          return 0
        }
      }
      else {
        ops.lrem(activeKey, 0, jobId)
      }

      ops.hdel(leasesKey, jobId)
      ops.hdel(jobKey, 'leaseToken')

      const attemptsMade = ops.hincrby(jobKey, 'attemptsMade', 1)
      if (removeMode === '1') {
        ops.del(jobKey)
        return attemptsMade
      }

      ops.hset(jobKey, 'finishedOn', nowStr, 'failedReason', failedReason, 'stacktrace', stacktrace)
      ops.lrem(failedKey, 0, jobId)
      ops.lpush(failedKey, jobId)

      if (removeMode.startsWith('cap:')) {
        const cap = Number(removeMode.slice(4))
        if (Number.isFinite(cap) && cap >= 0) {
          if (cap === 0) {
            ops.del(failedKey)
          }
          else {
            ops.ltrim(failedKey, 0, cap - 1)
          }
        }
      }
      return attemptsMade
    }

    case 'moveToDelayedRetry': {
      const [activeKey, delayedKey, jobKey, leasesKey] = keys
      const [jobId, processAtStr, failedReason, stacktrace, expectedToken] = args
      const currentLease = parseLease(ops.hget(leasesKey, jobId))
      if (expectedToken !== '' && currentLease && currentLease.token !== expectedToken) {
        return 0
      }

      ops.lrem(activeKey, 0, jobId)
      ops.hdel(leasesKey, jobId)
      ops.hdel(jobKey, 'finishedOn', 'processedOn', 'heartbeatAt', 'leaseToken')
      const attemptsMade = ops.hincrby(jobKey, 'attemptsMade', 1)
      ops.hset(jobKey, 'failedReason', failedReason, 'stacktrace', stacktrace)
      ops.zadd(delayedKey, Number(processAtStr), jobId)
      return attemptsMade
    }

    case 'retryImmediate': {
      const [activeKey, waitingKey, jobKey, leasesKey] = keys
      const [jobId, failedReason, stacktrace, expectedToken] = args
      const currentLease = parseLease(ops.hget(leasesKey, jobId))
      if (expectedToken !== '' && currentLease && currentLease.token !== expectedToken) {
        return 0
      }

      ops.lrem(activeKey, 0, jobId)
      ops.hdel(leasesKey, jobId)
      ops.hdel(jobKey, 'finishedOn', 'processedOn', 'heartbeatAt', 'leaseToken')
      const attemptsMade = ops.hincrby(jobKey, 'attemptsMade', 1)
      ops.hset(jobKey, 'failedReason', failedReason, 'stacktrace', stacktrace)
      ops.rpush(waitingKey, jobId)
      return attemptsMade
    }

    case 'retryFailedJob': {
      const [failedKey, waitingKey, jobKey] = keys
      const [jobId] = args
      if (ops.lrem(failedKey, 0, jobId) === 0) {
        return 0
      }
      ops.hdel(jobKey, 'finishedOn', 'failedReason', 'processedOn', 'heartbeatAt', 'leaseToken')
      ops.lrem(waitingKey, 0, jobId)
      ops.rpush(waitingKey, jobId)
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
      ] = keys
      const [jobId] = args
      ops.lrem(activeKey, 0, jobId)
      ops.lrem(waitingKey, 0, jobId)
      ops.lrem(completedKey, 0, jobId)
      ops.lrem(failedKey, 0, jobId)
      ops.lrem(pausedKey, 0, jobId)
      ops.zrem(delayedKey, jobId)
      ops.srem(depWaitKey, jobId)
      ops.hdel(leasesKey, jobId)
      const dependents = ops.smembers(dependentsKey)
      ops.del(jobKey, dependentsKey)
      return dependents
    }

    case 'bulkPauseJob': {
      const [waitingKey, delayedKey, pausedKey, jobKey] = keys
      const [jobId] = args
      if (ops.exists(jobKey) === 0) {
        return 0
      }
      const fromWaiting = ops.lrem(waitingKey, 0, jobId)
      const delayScore = ops.zscore(delayedKey, jobId)
      const fromDelayed = ops.zrem(delayedKey, jobId)
      if (fromWaiting > 0 || fromDelayed > 0) {
        if (delayScore !== null) {
          ops.hset(jobKey, 'pausedDelayScore', delayScore)
        }
        ops.hset(jobKey, 'status', 'paused')
        ops.rpush(pausedKey, jobId)
        return 1
      }
      return 0
    }

    case 'bulkResumeJob': {
      const [pausedKey, waitingKey, delayedKey, jobKey] = keys
      const [jobId, nowStr] = args
      if (ops.lrem(pausedKey, 0, jobId) === 0) {
        return 0
      }
      const delayScore = toFiniteNumber(ops.hget(jobKey, 'pausedDelayScore'))
      ops.hdel(jobKey, 'pausedDelayScore', 'status')
      if (delayScore !== null && delayScore > Number(nowStr)) {
        ops.zadd(delayedKey, delayScore, jobId)
      }
      else {
        ops.rpush(waitingKey, jobId)
      }
      return 1
    }

    case 'unblockDependent': {
      const [depWaitKey, waitingKey, delayedKey] = keys
      const [depJobId, processAtStr, lifo] = args
      if (ops.srem(depWaitKey, depJobId) === 0) {
        return 0
      }
      const processAt = Number(processAtStr) || 0
      if (processAt > 0) {
        ops.zadd(delayedKey, processAt, depJobId)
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
      const [activeKey, waitingKey, failedKey, jobKey, leasesKey] = keys
      const [jobId, cutoffStr, maxStalledStr, nowStr, failReason] = args
      const cutoff = Number(cutoffStr)
      const maxStalled = Number(maxStalledStr) || 3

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
        return 0
      }

      if (ops.lrem(activeKey, 0, jobId) === 0) {
        return 0
      }

      ops.hdel(leasesKey, jobId)
      ops.hdel(jobKey, 'leaseToken', 'heartbeatAt', 'processedOn')

      const stalledCount = toFiniteNumber(ops.hget(jobKey, 'stalledCount')) ?? 0
      if (stalledCount < maxStalled) {
        ops.hincrby(jobKey, 'stalledCount', 1)
        ops.hincrby(jobKey, 'attemptsMade', 1)
        ops.rpush(waitingKey, jobId)
        return 1
      }

      ops.hincrby(jobKey, 'stalledCount', 1)
      ops.hincrby(jobKey, 'attemptsMade', 1)
      ops.hset(jobKey, 'finishedOn', nowStr, 'failedReason', failReason)
      ops.lrem(failedKey, 0, jobId)
      ops.lpush(failedKey, jobId)
      return 2
    }

    case 'lockRelease': {
      if (ops.get(keys[0]) === args[0]) {
        return ops.del(keys[0])
      }
      return 0
    }

    case 'lockExtend': {
      if (ops.get(keys[0]) === args[0]) {
        return ops.pexpire(keys[0], Number(args[1]))
      }
      return 0
    }

    case 'leaderHeartbeat': {
      const current = ops.get(keys[0])
      if (!current || !current.startsWith(args[0])) {
        return 0
      }
      ops.set(keys[0], args[1], { px: Number(args[2]) })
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
        ops.expire(keys[0], ttl)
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
      const count = Number(args[0]) || 100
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

    case 'priorityMoveBatch': {
      const maxCount = Number(args[0]) || 100
      let moved = 0
      for (let i = 0; i < maxCount; i++) {
        const jobId = ops.lpop(keys[0])
        if (jobId === null) break
        ops.rpush(keys[1], jobId)
        moved += 1
      }
      return moved
    }

    case 'changePriority': {
      if (ops.lrem(keys[0], 0, args[0]) === 0) {
        return 0
      }
      ops.hset(keys[2], 'opts', args[1])
      if (args[2] === '1') {
        ops.lpush(keys[1], args[0])
      }
      else {
        ops.rpush(keys[1], args[0])
      }
      return 1
    }
  }
}
