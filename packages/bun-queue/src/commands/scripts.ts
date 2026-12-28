/**
 * Bundled, Dragonfly- and Redis-Cluster-safe atomic Lua scripts for bun-queue.
 *
 * Every key accessed by a script is declared explicitly in KEYS[] (no dynamic
 * key concatenation inside Lua), and every script is embedded as a string so
 * both ESM builds and `bun build --compile` binaries execute with zero runtime
 * filesystem I/O.
 */

import { NEGATIVE_PRIORITY_SCORE } from '../priority'

export interface BundledScript {
  readonly name: ScriptName
  readonly numberOfKeys: number
  readonly lua: string
}

export type ScriptName =
  | 'rateLimit'
  | 'reserveStart'
  | 'addJob'
  | 'promoteAndClaim'
  | 'heartbeat'
  | 'moveToCompleted'
  | 'moveToFailed'
  | 'moveToDelayedRetry'
  | 'retryImmediate'
  | 'retryFailedJob'
  | 'removeJob'
  | 'discardJob'
  | 'advanceSchedule'
  | 'bulkPauseJob'
  | 'bulkResumeJob'
  | 'resolveDependency'
  | 'stalledRecover'
  | 'lockRelease'
  | 'lockExtend'
  | 'leaderHeartbeat'
  | 'leaderStepDown'
  | 'middlewareRateLimit'
  | 'batchClaim'
  | 'batchFinish'
  | 'batchHeartbeat'
  | 'dlqClearBatch'
  | 'dlqPushWithCap'
  | 'groupRemoveQueue'
  | 'startJob'
  | 'drainBatch'
  | 'updatePriority'
  | 'lockAcquireWithFence'
  | 'jobUpdateField'
  | 'jobLog'
  | 'jobGetState'
  | 'busBatchCancel'
  | 'busBatchRecordOutcome'
  | 'adoptLegacyPause'

/**
 * Take a job that was not running out of the state it was in. Finishing a running job
 * skips this, so that its cost does not grow with the number of finished jobs.
 * Expects the keys of `moveToCompleted` and `moveToFailed`.
 */
const LEAVE_IDLE_STATE = `
    redis.call('LREM', KEYS[2], 0, jobId)
    redis.call('LREM', KEYS[5], 0, jobId)
    redis.call('ZREM', KEYS[6], jobId)
    redis.call('ZREM', KEYS[7], jobId)
    redis.call('LREM', KEYS[8], 0, jobId)
    redis.call('HDEL', KEYS[9], jobId)
    redis.call('SREM', KEYS[10], jobId)
    redis.call('LREM', KEYS[11], 0, jobId)
`.trim()

/** How many finished and removed jobs a queue remembers. */
export const REMEMBERED_OUTCOMES = 10_000

/**
 * Lua functions that tell idle workers about a job, see `WorkSignals`: `pushed(list)` after adding
 * one to a list, `scored(zset, jobId)` after adding one to a sorted set. A Redis user who may not
 * publish can still add jobs.
 */
const ANNOUNCE = `
local function pushed(list)
  if redis.call('LLEN', list) == 1 then
    redis.pcall('PUBLISH', list, '')
  end
end
local function scored(zset, jobId)
  if redis.call('ZRANGE', zset, 0, 0)[1] == jobId then
    redis.pcall('PUBLISH', zset, '')
  end
end`

/**
 * Scores in the prioritized zset: the highest priority first, and jobs of the same priority in
 * the order they became ready. Redis hands out the order, so it holds across processes.
 */
const RANK = `
local function rank(seqKey, priority)
  return (1000000 - tonumber(priority)) * 1000000000 + redis.call('INCR', seqKey) % 1000000000
end
`.trim()

/**
 * Remember the outcome of jobs whose hash is deleted as they finish: 'c:' completed, 'f:' failed.
 * A job that is added later and depends on one of them can tell that it is done.
 */
const REMEMBER = `
local function remember(key, now, outcome, ids)
  if #ids == 0 then
    return
  end
  for i = 1, #ids do
    redis.call('ZADD', key, tonumber(now), outcome .. ids[i])
  end
  redis.call('ZREMRANGEBYRANK', key, 0, -${REMEMBERED_OUTCOMES + 1})
end
`.trim()

const SCRIPTS_MAP: Record<ScriptName, BundledScript> = {
  /**
   * Sliding-window rate limiter.
   * KEYS[1] = full rate-limit key
   * ARGV[1] = max
   * ARGV[2] = duration (ms)
   * ARGV[3] = now (ms)
   * ARGV[4] = unique member id (UUID)
   * ARGV[5] = peekOnly ('1' for read-only check, '0' to consume)
   * Returns: { limited (0|1), remaining, timeToResetMs }
   */
  rateLimit: {
    name: 'rateLimit',
    numberOfKeys: 1,
    lua: `
local rateLimitKey = KEYS[1]
local max = tonumber(ARGV[1])
local duration = tonumber(ARGV[2])
local now = tonumber(ARGV[3])
local memberId = ARGV[4]
local peekOnly = ARGV[5] == '1'

redis.call('ZREMRANGEBYSCORE', rateLimitKey, '-inf', now - duration)
local tokenCount = redis.call('ZCARD', rateLimitKey)
local limited = 0
if tokenCount >= max then
  limited = 1
end

local timeToReset = 0
if tokenCount > 0 then
  local oldest = redis.call('ZRANGE', rateLimitKey, 0, 0, 'WITHSCORES')
  if oldest and oldest[2] then
    timeToReset = math.max(0, (tonumber(oldest[2]) + duration) - now)
  end
end

if limited == 0 and not peekOnly then
  redis.call('ZADD', rateLimitKey, now, memberId)
  if duration > 0 then
    redis.call('PEXPIRE', rateLimitKey, math.ceil(duration))
  end
  tokenCount = tokenCount + 1
  if timeToReset == 0 then
    timeToReset = duration
  end
end

local remaining = math.max(0, max - tokenCount)
return { limited, remaining, timeToReset }
`.trim(),
  },

  /**
   * Let a claimed job start if its rate limit allows it now, or plan the earliest time that it
   * does. Planned times count towards the limit, so every job gets one of its own.
   * KEYS[1] = recent job starts
   * KEYS[2] = planned job starts
   * KEYS[3] = job hash, whose processedOn is set to the start
   * ARGV[1] = jobId ('' = only look)
   * ARGV[2] = most job starts per window
   * ARGV[3] = length of the window (ms)
   * ARGV[4] = now (ms)
   * ARGV[5] = unique id of this start
   * Returns: 0 to start now, otherwise the time to start at (ms)
   */
  reserveStart: {
    name: 'reserveStart',
    numberOfKeys: 3,
    lua: `
local jobId = ARGV[1]
local max = tonumber(ARGV[2])
local duration = tonumber(ARGV[3])
local now = tonumber(ARGV[4])

redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - duration)
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now - duration)
local wasPlanned = jobId ~= '' and redis.call('ZREM', KEYS[2], jobId) == 1
local started = redis.call('ZCARD', KEYS[1])
local planned = redis.call('ZCARD', KEYS[2])

-- A job whose time has come goes ahead of the jobs planned after it
if started < max and (wasPlanned or started + planned < max) then
  if jobId ~= '' then
    redis.call('ZADD', KEYS[1], now, ARGV[5])
    redis.call('PEXPIRE', KEYS[1], duration)
    redis.call('HSET', KEYS[3], 'processedOn', now)
  end
  return 0
end

-- There is room again once the start that is max places back leaves the window. New jobs line
-- up behind the planned ones; a job that was planned only waits for the starts.
local startAt = nil
if not wasPlanned and planned >= max then
  local before = redis.call('ZRANGE', KEYS[2], -max, -max, 'WITHSCORES')
  startAt = math.max(now, tonumber(before[2])) + duration
else
  local back = wasPlanned and max or max - planned
  local before = redis.call('ZRANGE', KEYS[1], -back, -back, 'WITHSCORES')
  startAt = tonumber(before[2]) + duration
end
if jobId ~= '' then
  redis.call('ZADD', KEYS[2], startAt, jobId)
  redis.call('PEXPIRE', KEYS[2], startAt - now + duration)
end
return startAt
`.trim(),
  },

  /**
   * Atomically create a job: reject a taken jobId, a duplicate dedup id or a full queue
   * without writing anything, otherwise reserve the dedup id, store the hash and enqueue it.
   * KEYS[1] = job hash
   * KEYS[2] = waiting list
   * KEYS[3] = delayed zset
   * KEYS[4] = prioritized zset
   * KEYS[5] = delayed-priorities hash
   * KEYS[6] = dedup key (only touched when ARGV[5] is non-empty)
   * KEYS[7] = priority sequence
   * KEYS[8] = dependency-wait set
   * KEYS[9] = set of jobs that this one waits for
   * ARGV[1] = jobId
   * ARGV[2] = mode ('wait' | 'lifo' | 'delay' | 'priority' | 'dep')
   * ARGV[3] = processAt of a delayed job (ms)
   * ARGV[4] = priority ('' = none)
   * ARGV[5] = dedup TTL in ms ('' = no dedup, '0' = held until the job finishes)
   * ARGV[6] = extend the dedup TTL on a duplicate ('1' or '0')
   * ARGV[7] = maxQueueSize (0 = unbounded)
   * ARGV[8] = overflow policy ('reject' | 'dropOldest')
   * ARGV[9] = number of jobs that this one waits for, followed by those
   * ARGV[..n] = field, value pairs for HSET
   * Returns: { 1 } created, { 1, droppedJobId } created after evicting a job,
   *          { 0 } jobId taken, { 2, existingJobId } duplicate dedup id, { 3 } queue full
   */
  addJob: {
    name: 'addJob',
    numberOfKeys: 9,
    lua: `
${ANNOUNCE}
${RANK}
if redis.call('EXISTS', KEYS[1]) == 1 then
  return { 0 }
end

local jobId = ARGV[1]
local mode = ARGV[2]
local dedupTtl = tonumber(ARGV[5])

if dedupTtl then
  local holder = redis.call('GET', KEYS[6])
  if holder then
    if ARGV[6] == '1' and dedupTtl > 0 then
      redis.call('PEXPIRE', KEYS[6], dedupTtl)
    end
    return { 2, holder }
  end
end

local maxSize = tonumber(ARGV[7]) or 0
local dropped = nil
if maxSize > 0 then
  local pending = redis.call('LLEN', KEYS[2]) + redis.call('ZCARD', KEYS[3]) + redis.call('ZCARD', KEYS[4])
  if pending >= maxSize then
    if ARGV[8] ~= 'dropOldest' then
      return { 3 }
    end
    dropped = redis.call('LPOP', KEYS[2])
    if not dropped then
      dropped = redis.call('ZRANGE', KEYS[4], -1, -1)[1]
      if dropped then
        redis.call('ZREM', KEYS[4], dropped)
      else
        dropped = redis.call('ZRANGE', KEYS[3], 0, 0)[1]
        redis.call('ZREM', KEYS[3], dropped)
      end
    end
  end
end

if dedupTtl then
  if dedupTtl > 0 then
    redis.call('SET', KEYS[6], jobId, 'PX', dedupTtl)
  else
    redis.call('SET', KEYS[6], jobId)
  end
end

local dependencies = tonumber(ARGV[9])
redis.call('HSET', KEYS[1], unpack(ARGV, 10 + dependencies))

if mode == 'delay' then
  if ARGV[4] ~= '' then
    redis.call('HSET', KEYS[5], jobId, ARGV[4])
  end
  redis.call('ZADD', KEYS[3], tonumber(ARGV[3]), jobId)
  scored(KEYS[3], jobId)
elseif mode == 'priority' then
  redis.call('ZADD', KEYS[4], rank(KEYS[7], ARGV[4]), jobId)
  scored(KEYS[4], jobId)
elseif mode == 'lifo' then
  redis.call('LPUSH', KEYS[2], jobId)
  pushed(KEYS[2])
elseif mode == 'wait' then
  redis.call('RPUSH', KEYS[2], jobId)
  pushed(KEYS[2])
elseif dependencies > 0 then
  redis.call('SADD', KEYS[8], jobId)
  redis.call('SADD', KEYS[9], unpack(ARGV, 10, 9 + dependencies))
end

if dropped then
  return { 1, dropped }
end
return { 1 }
`.trim(),
  },

  /**
   * Atomically promote due delayed jobs (preserving priority) AND claim up to maxCount jobs
   * by priority. Jobs without one count as priority 0: after the positive ones, before the negative ones.
   * KEYS[1] = delayed zset
   * KEYS[2] = waiting list
   * KEYS[3] = active list
   * KEYS[4] = paused flag key
   * KEYS[5] = active-leases hash
   * KEYS[6] = prioritized zset
   * KEYS[7] = delayed-priorities hash
   * KEYS[8] = priority sequence
   * KEYS[9] = recent job starts, for the rate limit
   * ARGV[1] = maxCount
   * ARGV[2] = now (ms)
   * ARGV[3] = leaseToken
   * ARGV[4] = promoteLimit
   * ARGV[5] = most job starts per window ('' = no limit)
   * ARGV[6] = length of the window (ms)
   * Returns: array of claimed jobIds
   */
  promoteAndClaim: {
    name: 'promoteAndClaim',
    numberOfKeys: 9,
    lua: `
${RANK}
local promoteLimit = tonumber(ARGV[4])
if not promoteLimit then
  promoteLimit = 100
end
if promoteLimit > 0 then
  local due = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[2], 'LIMIT', 0, promoteLimit)
  for i = 1, #due do
    local jid = due[i]
    if redis.call('ZREM', KEYS[1], jid) == 1 then
      local priority = tonumber(redis.call('HGET', KEYS[7], jid))
      if priority then
        redis.call('HDEL', KEYS[7], jid)
        -- Up to 0.1.12 this was the score itself
        local score = priority > 1000000 and priority or rank(KEYS[8], priority)
        redis.call('ZADD', KEYS[6], score, jid)
      else
        redis.call('RPUSH', KEYS[2], jid)
      end
    end
  end
end

if redis.call('EXISTS', KEYS[4]) == 1 then
  return {}
end

local maxCount = tonumber(ARGV[1])
if not maxCount then
  maxCount = 1
end
local maxStarts = tonumber(ARGV[5])
if maxStarts then
  redis.call('ZREMRANGEBYSCORE', KEYS[9], '-inf', tonumber(ARGV[2]) - tonumber(ARGV[6]))
  maxCount = math.min(maxCount, maxStarts - redis.call('ZCARD', KEYS[9]))
end
if maxCount <= 0 then
  return {}
end

local leaseValue = ARGV[2] .. ':' .. ARGV[3]
local claimed = {}

for i = 1, maxCount do
  local jobId = nil
  local first = redis.call('ZRANGE', KEYS[6], 0, 0, 'WITHSCORES')
  if not first[1] or tonumber(first[2]) >= ${NEGATIVE_PRIORITY_SCORE} then
    jobId = redis.call('LPOP', KEYS[2])
  end
  if not jobId and first[1] then
    jobId = first[1]
    redis.call('ZREM', KEYS[6], jobId)
  end
  if not jobId then
    break
  end
  redis.call('LPUSH', KEYS[3], jobId)
  redis.call('HSET', KEYS[5], jobId, leaseValue)
  claimed[#claimed + 1] = jobId
  if maxStarts then
    redis.call('ZADD', KEYS[9], tonumber(ARGV[2]), jobId .. ':' .. ARGV[3])
  end
end
if maxStarts and #claimed > 0 then
  redis.call('PEXPIRE', KEYS[9], tonumber(ARGV[6]))
end

return claimed
`.trim(),
  },

  /**
   * Heartbeat an active job in O(1) using active-leases hash, verifying job hash existence & lease token.
   * KEYS[1] = active list
   * KEYS[2] = active-leases hash
   * KEYS[3] = job hash
   * ARGV[1] = jobId
   * ARGV[2] = now (ms)
   * ARGV[3] = leaseToken (empty string skips token check for manual heartbeats)
   * Returns: 1 if renewed, 0 if job is no longer active, hash missing, or lease was lost
   */
  heartbeat: {
    name: 'heartbeat',
    numberOfKeys: 3,
    lua: `
if redis.call('EXISTS', KEYS[3]) == 0 then
  return 0
end

if redis.call('HGET', KEYS[3], 'cancelled') == '1' then
  return 2
end

local expectedToken = ARGV[3]
local currentLease = redis.call('HGET', KEYS[2], ARGV[1])

if expectedToken ~= '' then
  if not currentLease then
    return 0
  end
  local sep = string.find(currentLease, ':', 1, true)
  local storedToken = sep and string.sub(currentLease, sep + 1) or currentLease
  if storedToken ~= expectedToken then
    return 0
  end
  redis.call('HSET', KEYS[2], ARGV[1], ARGV[2] .. ':' .. expectedToken)
else
  if not currentLease then
    if not redis.call('LPOS', KEYS[1], ARGV[1]) then
      return 0
    end
  else
    local sep = string.find(currentLease, ':', 1, true)
    local storedToken = sep and string.sub(currentLease, sep + 1) or currentLease
    redis.call('HSET', KEYS[2], ARGV[1], ARGV[2] .. ':' .. storedToken)
  end
end

redis.call('HSET', KEYS[3], 'heartbeatAt', ARGV[2])
return 1
`.trim(),
  },

  /**
   * Atomically move an active job to completed (or remove it when removeOnComplete is set).
   * KEYS[1] = active list
   * KEYS[2] = completed list
   * KEYS[3] = job hash
   * KEYS[4] = active-leases hash
   * KEYS[5..11] = waiting, prioritized, delayed, paused, delayed-priorities, dependency-wait, failed
   * KEYS[12] = outcomes of removed jobs
   * ARGV[1] = jobId
   * ARGV[2] = now (ms)
   * ARGV[3] = returnvalue JSON
   * ARGV[4] = leaseToken (empty string bypasses token check for direct calls)
   * ARGV[5] = removeOnComplete ('1' = delete immediately, '0' = keep, 'cap:<n>' = keep last n)
   * ARGV[6] = optional '1' to return { status, evictedIds... } instead of scalar status
   * Returns: 1 (or { 1, ...evictedIds } when ARGV[6]=='1') if moved, 0 if lease mismatch / missing hash / not active
   */
  moveToCompleted: {
    name: 'moveToCompleted',
    numberOfKeys: 12,
    lua: `
${REMEMBER}
local jobId = ARGV[1]
local expectedToken = ARGV[4]
local wantEvicted = ARGV[6] == '1'
local currentLease = redis.call('HGET', KEYS[4], jobId)

if expectedToken ~= '' then
  if not currentLease then
    return wantEvicted and { 0 } or 0
  end
  local sep = string.find(currentLease, ':', 1, true)
  local storedToken = sep and string.sub(currentLease, sep + 1) or currentLease
  if storedToken ~= expectedToken then
    return wantEvicted and { 0 } or 0
  end
  if redis.call('EXISTS', KEYS[3]) == 0 then
    redis.call('LREM', KEYS[1], 0, jobId)
    redis.call('HDEL', KEYS[4], jobId)
    return wantEvicted and { 0 } or 0
  end
  if redis.call('LREM', KEYS[1], 0, jobId) == 0 then
    redis.call('HDEL', KEYS[4], jobId)
    return wantEvicted and { 0 } or 0
  end
else
  if redis.call('EXISTS', KEYS[3]) == 0 then
    redis.call('LREM', KEYS[1], 0, jobId)
    redis.call('HDEL', KEYS[4], jobId)
    return wantEvicted and { 0 } or 0
  end
  if redis.call('LREM', KEYS[1], 0, jobId) == 0 then
    ${LEAVE_IDLE_STATE}
  end
end

redis.call('HDEL', KEYS[4], jobId)
redis.call('HDEL', KEYS[3], 'failedReason', 'leaseToken')

local removeMode = ARGV[5]
local isCapZero = false
local cap = nil
if string.sub(removeMode, 1, 4) == 'cap:' then
  cap = tonumber(string.sub(removeMode, 5))
  if cap and cap == 0 then
    isCapZero = true
  end
end

if removeMode == '1' or isCapZero then
  redis.call('DEL', KEYS[3])
  remember(KEYS[12], ARGV[2], 'c:', { jobId })
  if isCapZero then
    local existing = redis.call('LRANGE', KEYS[2], 0, -1)
    redis.call('DEL', KEYS[2])
    remember(KEYS[12], ARGV[2], 'c:', existing)
    if wantEvicted then
      local out = { 1 }
      for i = 1, #existing do out[#out + 1] = existing[i] end
      return out
    end
  end
  return wantEvicted and { 1 } or 1
end

redis.call('HSET', KEYS[3], 'finishedOn', ARGV[2], 'returnvalue', ARGV[3])
redis.call('LPUSH', KEYS[2], jobId)

local evicted = {}
if cap and cap > 0 then
  evicted = redis.call('LRANGE', KEYS[2], cap, -1)
  if #evicted > 0 then
    redis.call('LTRIM', KEYS[2], 0, cap - 1)
    remember(KEYS[12], ARGV[2], 'c:', evicted)
  end
end

if wantEvicted then
  local out = { 1 }
  for i = 1, #evicted do out[#out + 1] = evicted[i] end
  return out
end
return 1
`.trim(),
  },

  /**
   * Atomically move an active job to failed (terminal failure).
   * KEYS[1] = active list
   * KEYS[2] = failed list
   * KEYS[3] = job hash
   * KEYS[4] = active-leases hash
   * KEYS[5..11] = waiting, prioritized, delayed, paused, delayed-priorities, dependency-wait, completed
   * KEYS[12] = outcomes of removed jobs
   * ARGV[1] = jobId
   * ARGV[2] = now (ms)
   * ARGV[3] = failedReason
   * ARGV[4] = stacktrace JSON
   * ARGV[5] = leaseToken
   * ARGV[6] = removeOnFail ('1' | '0' | 'cap:<n>')
   * ARGV[7] = optional '1' to return { attemptsMade, ...evictedIds }
   * Returns: new attemptsMade (or { attemptsMade, ...evictedIds }), or 0 on mismatch/missing hash
   */
  moveToFailed: {
    name: 'moveToFailed',
    numberOfKeys: 12,
    lua: `
${REMEMBER}
local jobId = ARGV[1]
local expectedToken = ARGV[5]
local wantEvicted = ARGV[7] == '1'
local currentLease = redis.call('HGET', KEYS[4], jobId)

if expectedToken ~= '' then
  if not currentLease then
    return wantEvicted and { 0 } or 0
  end
  local sep = string.find(currentLease, ':', 1, true)
  local storedToken = sep and string.sub(currentLease, sep + 1) or currentLease
  if storedToken ~= expectedToken then
    return wantEvicted and { 0 } or 0
  end
  if redis.call('EXISTS', KEYS[3]) == 0 then
    redis.call('LREM', KEYS[1], 0, jobId)
    redis.call('HDEL', KEYS[4], jobId)
    return wantEvicted and { 0 } or 0
  end
  if redis.call('LREM', KEYS[1], 0, jobId) == 0 then
    redis.call('HDEL', KEYS[4], jobId)
    return wantEvicted and { 0 } or 0
  end
else
  if redis.call('EXISTS', KEYS[3]) == 0 then
    redis.call('LREM', KEYS[1], 0, jobId)
    redis.call('HDEL', KEYS[4], jobId)
    return wantEvicted and { 0 } or 0
  end
  if redis.call('LREM', KEYS[1], 0, jobId) == 0 then
    ${LEAVE_IDLE_STATE}
  end
end

redis.call('HDEL', KEYS[4], jobId)
redis.call('HDEL', KEYS[3], 'leaseToken')

local attemptsMade = redis.call('HINCRBY', KEYS[3], 'attemptsMade', 1)
local removeMode = ARGV[6]
local isCapZero = false
local cap = nil
if string.sub(removeMode, 1, 4) == 'cap:' then
  cap = tonumber(string.sub(removeMode, 5))
  if cap and cap == 0 then
    isCapZero = true
  end
end

if removeMode == '1' or isCapZero then
  redis.call('DEL', KEYS[3])
  remember(KEYS[12], ARGV[2], 'f:', { jobId })
  if isCapZero then
    local existing = redis.call('LRANGE', KEYS[2], 0, -1)
    redis.call('DEL', KEYS[2])
    remember(KEYS[12], ARGV[2], 'f:', existing)
    if wantEvicted then
      local out = { attemptsMade }
      for i = 1, #existing do out[#out + 1] = existing[i] end
      return out
    end
  end
  return wantEvicted and { attemptsMade } or attemptsMade
end

redis.call('HSET', KEYS[3], 'finishedOn', ARGV[2], 'failedReason', ARGV[3], 'stacktrace', ARGV[4])
redis.call('LPUSH', KEYS[2], jobId)

local evicted = {}
if cap and cap > 0 then
  evicted = redis.call('LRANGE', KEYS[2], cap, -1)
  if #evicted > 0 then
    redis.call('LTRIM', KEYS[2], 0, cap - 1)
    remember(KEYS[12], ARGV[2], 'f:', evicted)
  end
end

if wantEvicted then
  local out = { attemptsMade }
  for i = 1, #evicted do out[#out + 1] = evicted[i] end
  return out
end
return attemptsMade
`.trim(),
  },

  /**
   * Atomically move a retryable failed active job to delayed (with strict lease + existence fencing
   * and optional priority preservation).
   * KEYS[1] = active list
   * KEYS[2] = delayed zset
   * KEYS[3] = job hash
   * KEYS[4] = active-leases hash
   * KEYS[5] = delayed-priorities hash
   * ARGV[1] = jobId
   * ARGV[2] = processAt (ms)
   * ARGV[3] = failedReason
   * ARGV[4] = stacktrace JSON
   * ARGV[5] = leaseToken
   * ARGV[6] = optional '1' to preserve attemptsMade
   * ARGV[7] = optional priority to promote the job with
   * Returns: new attemptsMade (or current attemptsMade when ARGV[6]=='1', minimum 1), or 0 if lease mismatch / deleted
   */
  moveToDelayedRetry: {
    name: 'moveToDelayedRetry',
    numberOfKeys: 5,
    lua: `
${ANNOUNCE}
local jobId = ARGV[1]
local expectedToken = ARGV[5]
local preserveAttempt = ARGV[6] == '1'
local currentLease = redis.call('HGET', KEYS[4], jobId)

if expectedToken ~= '' then
  if not currentLease then
    return 0
  end
  local sep = string.find(currentLease, ':', 1, true)
  local storedToken = sep and string.sub(currentLease, sep + 1) or currentLease
  if storedToken ~= expectedToken then
    return 0
  end
  if redis.call('EXISTS', KEYS[3]) == 0 then
    redis.call('LREM', KEYS[1], 0, jobId)
    redis.call('HDEL', KEYS[4], jobId)
    return 0
  end
  if redis.call('LREM', KEYS[1], 0, jobId) == 0 then
    redis.call('HDEL', KEYS[4], jobId)
    return 0
  end
else
  if redis.call('EXISTS', KEYS[3]) == 0 then
    redis.call('LREM', KEYS[1], 0, jobId)
    redis.call('HDEL', KEYS[4], jobId)
    return 0
  end
  redis.call('LREM', KEYS[1], 0, jobId)
end

redis.call('HDEL', KEYS[4], jobId)
redis.call('HDEL', KEYS[3], 'finishedOn', 'processedOn', 'heartbeatAt', 'leaseToken')
local attemptsMade = tonumber(redis.call('HGET', KEYS[3], 'attemptsMade')) or 0
if not preserveAttempt then
  attemptsMade = redis.call('HINCRBY', KEYS[3], 'attemptsMade', 1)
  redis.call('HSET', KEYS[3], 'failedReason', ARGV[3], 'stacktrace', ARGV[4])
end
if ARGV[7] and ARGV[7] ~= '' then
  redis.call('HSET', KEYS[5], jobId, ARGV[7])
end
redis.call('ZADD', KEYS[2], tonumber(ARGV[2]), jobId)
scored(KEYS[2], jobId)
return preserveAttempt and math.max(1, attemptsMade) or attemptsMade
`.trim(),
  },

  /**
   * Atomically move a retryable failed active job immediately back to prioritized or waiting
   * (with strict lease + existence fencing).
   * KEYS[1] = active list
   * KEYS[2] = waiting list
   * KEYS[3] = job hash
   * KEYS[4] = active-leases hash
   * KEYS[5] = prioritized zset
   * KEYS[6] = priority sequence
   * ARGV[1] = jobId
   * ARGV[2] = failedReason
   * ARGV[3] = stacktrace JSON
   * ARGV[4] = leaseToken
   * ARGV[5] = optional '1' to preserve attemptsMade
   * ARGV[6] = optional priority
   * Returns: new attemptsMade (positive int), or 0 if lease mismatch / deleted
   */
  retryImmediate: {
    name: 'retryImmediate',
    numberOfKeys: 6,
    lua: `
${ANNOUNCE}
${RANK}
local jobId = ARGV[1]
local expectedToken = ARGV[4]
local preserveAttempt = ARGV[5] == '1'
local currentLease = redis.call('HGET', KEYS[4], jobId)

if expectedToken ~= '' then
  if not currentLease then
    return 0
  end
  local sep = string.find(currentLease, ':', 1, true)
  local storedToken = sep and string.sub(currentLease, sep + 1) or currentLease
  if storedToken ~= expectedToken then
    return 0
  end
  if redis.call('EXISTS', KEYS[3]) == 0 then
    redis.call('LREM', KEYS[1], 0, jobId)
    redis.call('HDEL', KEYS[4], jobId)
    return 0
  end
  if redis.call('LREM', KEYS[1], 0, jobId) == 0 then
    redis.call('HDEL', KEYS[4], jobId)
    return 0
  end
else
  if redis.call('EXISTS', KEYS[3]) == 0 then
    redis.call('LREM', KEYS[1], 0, jobId)
    redis.call('HDEL', KEYS[4], jobId)
    return 0
  end
  redis.call('LREM', KEYS[1], 0, jobId)
end

redis.call('HDEL', KEYS[4], jobId)
redis.call('HDEL', KEYS[3], 'finishedOn', 'processedOn', 'heartbeatAt', 'leaseToken')
local attemptsMade = tonumber(redis.call('HGET', KEYS[3], 'attemptsMade')) or 0
if not preserveAttempt then
  attemptsMade = redis.call('HINCRBY', KEYS[3], 'attemptsMade', 1)
  redis.call('HSET', KEYS[3], 'failedReason', ARGV[2], 'stacktrace', ARGV[3])
end
redis.call('LREM', KEYS[2], 0, jobId)
if ARGV[6] and ARGV[6] ~= '' then
  redis.call('ZADD', KEYS[5], rank(KEYS[6], ARGV[6]), jobId)
  scored(KEYS[5], jobId)
else
  redis.call('RPUSH', KEYS[2], jobId)
  pushed(KEYS[2])
end
return preserveAttempt and math.max(1, attemptsMade) or attemptsMade
`.trim(),
  },

  /**
   * Atomically retry a job currently in the failed list (preserving priority if provided).
   * KEYS[1] = failed list
   * KEYS[2] = waiting list
   * KEYS[3] = job hash
   * KEYS[4] = prioritized zset
   * KEYS[5] = priority sequence
   * ARGV[1] = jobId
   * ARGV[2] = optional priority
   * ARGV[3] = optional replacement job data (JSON)
   * Returns: 1 if retried, 0 if job was not in failed list or hash missing
   */
  retryFailedJob: {
    name: 'retryFailedJob',
    numberOfKeys: 5,
    lua: `
${ANNOUNCE}
${RANK}
local removed = redis.call('LREM', KEYS[1], 0, ARGV[1])
if removed == 0 then
  return 0
end
if redis.call('EXISTS', KEYS[3]) == 0 then
  return 0
end
redis.call('HDEL', KEYS[3], 'finishedOn', 'failedReason', 'processedOn', 'heartbeatAt', 'leaseToken', 'cancelled', 'cancelReason', 'dependencyFailed', 'expiresAt')
if ARGV[3] and ARGV[3] ~= '' then
  redis.call('HSET', KEYS[3], 'data', ARGV[3])
end
redis.call('LREM', KEYS[2], 0, ARGV[1])
if ARGV[2] and ARGV[2] ~= '' then
  redis.call('ZADD', KEYS[4], rank(KEYS[5], ARGV[2]), ARGV[1])
  scored(KEYS[4], ARGV[1])
else
  redis.call('RPUSH', KEYS[2], ARGV[1])
  pushed(KEYS[2])
end
return 1
`.trim(),
  },

  /**
   * Atomically remove a job from all state collections without WRONGTYPE errors.
   * KEYS[1] = active list
   * KEYS[2] = waiting list
   * KEYS[3] = completed list
   * KEYS[4] = failed list
   * KEYS[5] = paused list
   * KEYS[6] = delayed zset
   * KEYS[7] = dependency-wait set
   * KEYS[8] = job hash
   * KEYS[9] = dependents set
   * KEYS[10] = active-leases hash
   * KEYS[11] = prioritized zset
   * KEYS[12] = job logs list
   * KEYS[13] = pending-deps set
   * KEYS[14] = delayed-priorities hash
   * KEYS[15] = dedup key the job may hold
   * KEYS[16] = unique lock the job may hold
   * ARGV[1] = jobId
   * ARGV[2] = '1' to leave a running job alone
   * Returns: array of dependent jobIds, or 0 if the job is running and was left alone
   */
  removeJob: {
    name: 'removeJob',
    numberOfKeys: 16,
    lua: `
local jobId = ARGV[1]
if ARGV[2] == '1' and redis.call('HEXISTS', KEYS[10], jobId) == 1 then
  return 0
end
redis.call('LREM', KEYS[1], 0, jobId)
redis.call('LREM', KEYS[2], 0, jobId)
redis.call('LREM', KEYS[3], 0, jobId)
redis.call('LREM', KEYS[4], 0, jobId)
redis.call('LREM', KEYS[5], 0, jobId)
redis.call('ZREM', KEYS[6], jobId)
redis.call('SREM', KEYS[7], jobId)
redis.call('HDEL', KEYS[10], jobId)
redis.call('ZREM', KEYS[11], jobId)
redis.call('HDEL', KEYS[14], jobId)
for _, heldKey in ipairs({ KEYS[15], KEYS[16] }) do
  if redis.call('GET', heldKey) == jobId then
    redis.call('DEL', heldKey)
  end
end
local dependents = redis.call('SMEMBERS', KEYS[9])
redis.call('DEL', KEYS[8], KEYS[9], KEYS[12], KEYS[13])
return dependents
`.trim(),
  },

  /**
   * Move a recurring schedule on from one run to the next. Only the caller that names the
   * schedule's current run succeeds, so a run is never followed by two others.
   * KEYS[1] = schedule hash
   * KEYS[2] = set of schedule ids
   * ARGV[1] = schedule id
   * ARGV[2] = job id of the current run
   * ARGV[3] = job id of the next run ('' = the schedule is over)
   * ARGV[4] = time of the next run (ms)
   * Returns: 1 if the schedule moved on or ended, 0 if it is inactive, paused or already on another run
   */
  advanceSchedule: {
    name: 'advanceSchedule',
    numberOfKeys: 2,
    lua: `
local schedule = redis.call('HMGET', KEYS[1], 'active', 'paused', 'lastJobId')
if schedule[1] ~= '1' or schedule[2] == '1' or schedule[3] ~= ARGV[2] then
  return 0
end
if ARGV[3] == '' then
  redis.call('DEL', KEYS[1])
  redis.call('SREM', KEYS[2], ARGV[1])
  return 1
end
redis.call('HINCRBY', KEYS[1], 'count', 1)
redis.call('HSET', KEYS[1], 'lastJobId', ARGV[3], 'nextRunAt', ARGV[4])
return 1
`.trim(),
  },

  /**
   * Delete everything a job owns once it has been popped from its state collection, giving
   * back the dedup id and unique lock it still holds.
   * KEYS[1] = job hash
   * KEYS[2] = dependents set
   * KEYS[3] = job logs list
   * KEYS[4] = pending-deps set
   * KEYS[5] = delayed-priorities hash
   * KEYS[6] = dedup key the job may hold
   * KEYS[7] = unique lock the job may hold
   * ARGV[1] = jobId
   * Returns: 1 if the job hash existed, 0 otherwise
   */
  discardJob: {
    name: 'discardJob',
    numberOfKeys: 7,
    lua: `
local jobId = ARGV[1]
redis.call('HDEL', KEYS[5], jobId)
for _, heldKey in ipairs({ KEYS[6], KEYS[7] }) do
  if redis.call('GET', heldKey) == jobId then
    redis.call('DEL', heldKey)
  end
end
redis.call('DEL', KEYS[2], KEYS[3], KEYS[4])
return redis.call('DEL', KEYS[1])
`.trim(),
  },

  /**
   * Atomically move a job from waiting, delayed, or prioritized into the per-job paused list.
   * KEYS[1] = waiting list
   * KEYS[2] = delayed zset
   * KEYS[3] = paused list
   * KEYS[4] = job hash
   * KEYS[5] = prioritized zset
   * KEYS[6] = delayed-priorities hash
   * ARGV[1] = jobId
   * Returns: 1 if paused, 0 otherwise
   */
  bulkPauseJob: {
    name: 'bulkPauseJob',
    numberOfKeys: 6,
    lua: `
local jobId = ARGV[1]
if redis.call('EXISTS', KEYS[4]) == 0 then
  return 0
end
local fromWaiting = redis.call('LREM', KEYS[1], 0, jobId)
local delayScore = redis.call('ZSCORE', KEYS[2], jobId)
local fromDelayed = redis.call('ZREM', KEYS[2], jobId)
local prioScore = redis.call('ZSCORE', KEYS[5], jobId)
local fromPrioritized = redis.call('ZREM', KEYS[5], jobId)
if fromWaiting > 0 or fromDelayed > 0 or fromPrioritized > 0 then
  if delayScore then
    redis.call('HSET', KEYS[4], 'pausedDelayScore', tostring(delayScore))
    local priority = redis.call('HGET', KEYS[6], jobId)
    if priority then
      redis.call('HSET', KEYS[4], 'pausedPriority', priority)
      redis.call('HDEL', KEYS[6], jobId)
    end
  end
  if prioScore then
    redis.call('HSET', KEYS[4], 'pausedPriorityScore', tostring(prioScore))
  end
  redis.call('HSET', KEYS[4], 'status', 'paused')
  redis.call('RPUSH', KEYS[3], jobId)
  return 1
end
return 0
`.trim(),
  },

  /**
   * Atomically move a job from per-job paused list back to waiting, prioritized, or delayed.
   * KEYS[1] = paused list
   * KEYS[2] = waiting list
   * KEYS[3] = delayed zset
   * KEYS[4] = job hash
   * KEYS[5] = prioritized zset
   * KEYS[6] = delayed-priorities hash
   * ARGV[1] = jobId
   * ARGV[2] = now (ms)
   * Returns: 1 if resumed, 0 otherwise
   */
  bulkResumeJob: {
    name: 'bulkResumeJob',
    numberOfKeys: 6,
    lua: `
${ANNOUNCE}
local jobId = ARGV[1]
local removed = redis.call('LREM', KEYS[1], 0, jobId)
if removed == 0 then
  return 0
end
if redis.call('EXISTS', KEYS[4]) == 0 then
  return 0
end
local delayScore = tonumber(redis.call('HGET', KEYS[4], 'pausedDelayScore'))
local prioScore = tonumber(redis.call('HGET', KEYS[4], 'pausedPriorityScore'))
local priority = redis.call('HGET', KEYS[4], 'pausedPriority')
redis.call('HDEL', KEYS[4], 'pausedDelayScore', 'pausedPriorityScore', 'pausedPriority', 'status')
-- An overdue job with a priority is promoted by the next claim, which ranks it
if delayScore and (priority or delayScore > tonumber(ARGV[2])) then
  if priority then
    redis.call('HSET', KEYS[6], jobId, priority)
  end
  redis.call('ZADD', KEYS[3], delayScore, jobId)
  scored(KEYS[3], jobId)
elseif prioScore then
  redis.call('ZADD', KEYS[5], prioScore, jobId)
  scored(KEYS[5], jobId)
else
  redis.call('RPUSH', KEYS[2], jobId)
  pushed(KEYS[2])
end
return 1
`.trim(),
  },

  /**
   * Take a finished job off the list of jobs that another one waits for, and let that one into
   * the queue once nothing is left. A job that must not run because the dependency failed goes
   * into the queue at once: the worker that picks it up fails it.
   * KEYS[1] = hash of the waiting job
   * KEYS[2] = set of jobs it waits for
   * KEYS[3] = dependency-wait set
   * KEYS[4] = waiting list
   * KEYS[5] = delayed zset
   * KEYS[6] = prioritized zset
   * KEYS[7] = delayed-priorities hash
   * KEYS[8] = priority sequence
   * ARGV[1] = id of the waiting job
   * ARGV[2] = the finished job, as it is in KEYS[2]
   * ARGV[3] = why the waiting job must fail ('' = it can run)
   * ARGV[4] = processAt (ms, 0 for immediate)
   * ARGV[5] = lifo ('1' or '0')
   * ARGV[6] = priority ('' = none)
   * Returns: how many jobs it still waits for, or -1 if it does not wait (any more)
   */
  resolveDependency: {
    name: 'resolveDependency',
    numberOfKeys: 8,
    lua: `
${ANNOUNCE}
${RANK}
local jobId = ARGV[1]
if redis.call('SISMEMBER', KEYS[3], jobId) == 0 then
  return -1
end
if redis.call('EXISTS', KEYS[1]) == 0 then
  redis.call('SREM', KEYS[3], jobId)
  redis.call('DEL', KEYS[2])
  return -1
end

local processAt = tonumber(ARGV[4])
if ARGV[3] ~= '' then
  redis.call('HSET', KEYS[1], 'dependencyFailed', ARGV[3])
  redis.call('DEL', KEYS[2])
  processAt = 0
else
  redis.call('SREM', KEYS[2], ARGV[2])
  local remaining = redis.call('SCARD', KEYS[2])
  if remaining > 0 then
    return remaining
  end
end

redis.call('SREM', KEYS[3], jobId)
if processAt > 0 then
  if ARGV[6] ~= '' then
    redis.call('HSET', KEYS[7], jobId, ARGV[6])
  end
  redis.call('ZADD', KEYS[5], processAt, jobId)
  scored(KEYS[5], jobId)
elseif ARGV[6] ~= '' then
  redis.call('ZADD', KEYS[6], rank(KEYS[8], ARGV[6]), jobId)
  scored(KEYS[6], jobId)
elseif ARGV[5] == '1' then
  redis.call('LPUSH', KEYS[4], jobId)
  pushed(KEYS[4])
else
  redis.call('RPUSH', KEYS[4], jobId)
  pushed(KEYS[4])
end
return 0
`.trim(),
  },

  /**
   * Atomically recover or fail a stalled active job after verifying no recent heartbeat
   * and guarding against missing/deleted job hashes (preserving priority & removeOnFail caps).
   * KEYS[1] = active list
   * KEYS[2] = waiting list
   * KEYS[3] = failed list
   * KEYS[4] = job hash
   * KEYS[5] = active-leases hash
   * KEYS[6] = prioritized zset
   * KEYS[7] = job logs list
   * KEYS[8] = priority sequence
   * KEYS[9] = outcomes of removed jobs
   * ARGV[1] = jobId
   * ARGV[2] = cutoffTs (now - lease)
   * ARGV[3] = maxStalledRetries
   * ARGV[4] = now (ms)
   * ARGV[5] = failReason
   * ARGV[6] = optional removeOnFail ('1' | '0' | 'cap:<n>')
   * ARGV[7] = optional priority
   * ARGV[8] = optional '1' to return { outcome, ...evictedIds }
   * Returns: 0 = not stalled / orphan cleaned, 1 = requeued, 2 = failed (or array when ARGV[8]=='1')
   */
  stalledRecover: {
    name: 'stalledRecover',
    numberOfKeys: 9,
    lua: `
${ANNOUNCE}
${RANK}
${REMEMBER}
local jobId = ARGV[1]
local cutoff = tonumber(ARGV[2])
local maxStalled = tonumber(ARGV[3])
local wantEvicted = ARGV[8] == '1'
if not maxStalled then
  maxStalled = 3
end

if redis.call('EXISTS', KEYS[4]) == 0 then
  redis.call('LREM', KEYS[1], 0, jobId)
  redis.call('HDEL', KEYS[5], jobId)
  return wantEvicted and { 0 } or 0
end

local leaseVal = redis.call('HGET', KEYS[5], jobId)
local leaseTs = nil
if leaseVal then
  local sep = string.find(leaseVal, ':', 1, true)
  leaseTs = tonumber(sep and string.sub(leaseVal, 1, sep - 1) or leaseVal)
end

local hbTs = tonumber(redis.call('HGET', KEYS[4], 'heartbeatAt'))
local procTs = tonumber(redis.call('HGET', KEYS[4], 'processedOn'))
local seen = hbTs
if leaseTs and (not seen or leaseTs > seen) then
  seen = leaseTs
end
if not seen then
  seen = procTs
end

if seen and seen > cutoff then
  return wantEvicted and { 0 } or 0
end

if redis.call('LREM', KEYS[1], 0, jobId) == 0 then
  return wantEvicted and { 0 } or 0
end

redis.call('HDEL', KEYS[5], jobId)
redis.call('HDEL', KEYS[4], 'leaseToken', 'heartbeatAt', 'processedOn')

local stalledCount = tonumber(redis.call('HGET', KEYS[4], 'stalledCount')) or 0
if stalledCount < maxStalled then
  redis.call('HINCRBY', KEYS[4], 'stalledCount', 1)
  redis.call('HINCRBY', KEYS[4], 'attemptsMade', 1)
  if ARGV[7] and ARGV[7] ~= '' then
    redis.call('ZADD', KEYS[6], rank(KEYS[8], ARGV[7]), jobId)
    scored(KEYS[6], jobId)
  else
    redis.call('RPUSH', KEYS[2], jobId)
    pushed(KEYS[2])
  end
  return wantEvicted and { 1 } or 1
end

redis.call('HINCRBY', KEYS[4], 'stalledCount', 1)
redis.call('HINCRBY', KEYS[4], 'attemptsMade', 1)

local removeMode = ARGV[6] or '0'
local isCapZero = false
local cap = nil
if string.sub(removeMode, 1, 4) == 'cap:' then
  cap = tonumber(string.sub(removeMode, 5))
  if cap and cap == 0 then
    isCapZero = true
  end
end

if removeMode == '1' or isCapZero then
  redis.call('DEL', KEYS[4], KEYS[7])
  remember(KEYS[9], ARGV[4], 'f:', { jobId })
  if isCapZero then
    local existing = redis.call('LRANGE', KEYS[3], 0, -1)
    redis.call('DEL', KEYS[3])
    remember(KEYS[9], ARGV[4], 'f:', existing)
    if wantEvicted then
      local out = { 2 }
      for i = 1, #existing do out[#out + 1] = existing[i] end
      return out
    end
  end
  return wantEvicted and { 2 } or 2
end

redis.call('HSET', KEYS[4], 'finishedOn', ARGV[4], 'failedReason', ARGV[5])
redis.call('LREM', KEYS[3], 0, jobId)
redis.call('LPUSH', KEYS[3], jobId)

local evicted = {}
if cap and cap > 0 then
  evicted = redis.call('LRANGE', KEYS[3], cap, -1)
  if #evicted > 0 then
    redis.call('LTRIM', KEYS[3], 0, cap - 1)
    remember(KEYS[9], ARGV[4], 'f:', evicted)
  end
end

if wantEvicted then
  local out = { 2 }
  for i = 1, #evicted do out[#out + 1] = evicted[i] end
  return out
end
return 2
`.trim(),
  },

  /**
   * Atomic compare-and-delete for distributed lock release.
   * KEYS[1] = lockKey
   * ARGV[1] = token
   * Returns: 1 if released, 0 if not owned
   */
  lockRelease: {
    name: 'lockRelease',
    numberOfKeys: 1,
    lua: `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`.trim(),
  },

  /**
   * Atomic compare-and-pexpire for distributed lock extension.
   * KEYS[1] = lockKey
   * ARGV[1] = token
   * ARGV[2] = durationMs
   * Returns: 1 if extended, 0 if not owned
   */
  lockExtend: {
    name: 'lockExtend',
    numberOfKeys: 1,
    lua: `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  local ttl = math.floor(tonumber(ARGV[2]) or 0)
  if ttl <= 0 then
    return 0
  end
  return redis.call('PEXPIRE', KEYS[1], ttl)
end
return 0
`.trim(),
  },

  /**
   * Atomic leader heartbeat (only refreshes if this instance still owns leadership).
   * Stored value format: "<instanceId>|<term>|<timestamp>"
   * KEYS[1] = leaderKey
   * ARGV[1] = expectedPrefix ("<instanceId>|")
   * ARGV[2] = newValue
   * ARGV[3] = ttlMs
   * Returns: 1 if refreshed, 0 if leadership was lost
   */
  leaderHeartbeat: {
    name: 'leaderHeartbeat',
    numberOfKeys: 1,
    lua: `
local current = redis.call('GET', KEYS[1])
if not current then
  return 0
end
local prefix = ARGV[1]
if string.sub(current, 1, #prefix) ~= prefix then
  return 0
end
redis.call('SET', KEYS[1], ARGV[2], 'PX', math.max(1, math.floor(tonumber(ARGV[3]) or 1000)))
return 1
`.trim(),
  },

  /**
   * Atomic leader step-down (exact prefix check prevents worker-1 matching worker-10).
   * KEYS[1] = leaderKey
   * ARGV[1] = expectedPrefix ("<instanceId>|")
   * Returns: 1 if deleted, 0 if not leader
   */
  leaderStepDown: {
    name: 'leaderStepDown',
    numberOfKeys: 1,
    lua: `
local current = redis.call('GET', KEYS[1])
if not current then
  return 0
end
local prefix = ARGV[1]
if string.sub(current, 1, #prefix) == prefix then
  return redis.call('DEL', KEYS[1])
end
return 0
`.trim(),
  },

  /**
   * Atomic fixed-window counter for middleware rate-limiting / throttling.
   * KEYS[1] = counter key
   * ARGV[1] = max allowed
   * ARGV[2] = ttlSeconds
   * Returns: { allowed (0|1), currentCount, ms until the window ends }
   */
  middlewareRateLimit: {
    name: 'middlewareRateLimit',
    numberOfKeys: 1,
    lua: `
local max = tonumber(ARGV[1])
local ttl = tonumber(ARGV[2])
local current = tonumber(redis.call('GET', KEYS[1])) or 0
if current >= max then
  return { 0, current, math.max(0, redis.call('PTTL', KEYS[1])) }
end
local nextVal = redis.call('INCR', KEYS[1])
if nextVal == 1 and ttl > 0 then
  redis.call('EXPIRE', KEYS[1], math.ceil(ttl))
end
return { 1, nextVal, math.max(0, redis.call('PTTL', KEYS[1])) }
`.trim(),
  },

  /**
   * Claim a batch that is waiting, or whose process has not been heard of for a while.
   * KEYS[1] = batch hash key
   * ARGV[1] = now (ms)
   * ARGV[2] = token of the caller
   * ARGV[3] = time (ms) without a heartbeat after which a process counts as dead
   * Returns: 1 if claimed, 0 otherwise
   */
  batchClaim: {
    name: 'batchClaim',
    numberOfKeys: 1,
    lua: `
local status = redis.call('HGET', KEYS[1], 'status')
if status == 'active' then
  local seen = tonumber(redis.call('HGET', KEYS[1], 'heartbeatAt') or redis.call('HGET', KEYS[1], 'processingAt')) or 0
  if tonumber(ARGV[1]) - seen < tonumber(ARGV[3]) then
    return 0
  end
elseif status ~= 'waiting' then
  return 0
end
redis.call('HSET', KEYS[1], 'status', 'active', 'processingAt', ARGV[1], 'heartbeatAt', ARGV[1], 'token', ARGV[2])
return 1
`.trim(),
  },

  /**
   * Show that a claimed batch is being processed.
   * KEYS[1] = batch hash key
   * ARGV[1] = now (ms)
   * ARGV[2] = token of the caller
   * Returns: status of the batch, 'lost' if another process claimed it, 'gone' if it does not exist
   */
  batchHeartbeat: {
    name: 'batchHeartbeat',
    numberOfKeys: 1,
    lua: `
local status = redis.call('HGET', KEYS[1], 'status')
if not status then
  return 'gone'
end
if status == 'active' then
  if redis.call('HGET', KEYS[1], 'token') ~= ARGV[2] then
    return 'lost'
  end
  redis.call('HSET', KEYS[1], 'heartbeatAt', ARGV[1])
end
return status
`.trim(),
  },

  /**
   * End a batch, unless it has ended already.
   * KEYS[1] = batch hash key
   * ARGV[1] = new status
   * ARGV[2] = now (ms)
   * ARGV[3] = token of the process that claimed the batch, or '' for anyone
   * ARGV[4] = error message, or ''
   * Returns: status of the batch, 'lost' if another process claimed it, 'gone' if it does not exist
   */
  batchFinish: {
    name: 'batchFinish',
    numberOfKeys: 1,
    lua: `
local status = redis.call('HGET', KEYS[1], 'status')
if not status then
  return 'gone'
end
if status ~= 'waiting' and status ~= 'active' then
  return status
end
if ARGV[3] ~= '' and redis.call('HGET', KEYS[1], 'token') ~= ARGV[3] then
  return 'lost'
end
redis.call('HSET', KEYS[1], 'status', ARGV[1], 'finishedAt', ARGV[2])
if ARGV[1] == 'completed' then
  redis.call('HSET', KEYS[1], 'progress', '100')
end
if ARGV[4] ~= '' then
  redis.call('HSET', KEYS[1], 'error', ARGV[4])
end
return ARGV[1]
`.trim(),
  },

  /**
   * Atomically pop a batch of IDs from a DLQ list without dropping concurrently added items.
   * KEYS[1] = dlq list key
   * ARGV[1] = batchSize
   * Returns: array of popped jobIds
   */
  dlqClearBatch: {
    name: 'dlqClearBatch',
    numberOfKeys: 1,
    lua: `
local count = tonumber(ARGV[1])
if not count then
  count = 100
end
if count <= 0 then
  return {}
end
local items = redis.call('LRANGE', KEYS[1], 0, count - 1)
if #items > 0 then
  redis.call('LTRIM', KEYS[1], #items, -1)
end
return items
`.trim(),
  },

  /**
   * Atomically remove a queue from a group and clean up empty group metadata.
   * KEYS[1] = group members set
   * KEYS[2] = group meta hash
   * KEYS[3] = global groups set
   * ARGV[1] = queueName
   * ARGV[2] = groupName
   * Returns: remaining member count
   */
  groupRemoveQueue: {
    name: 'groupRemoveQueue',
    numberOfKeys: 3,
    lua: `
redis.call('SREM', KEYS[1], ARGV[1])
local remaining = redis.call('SCARD', KEYS[1])
if remaining == 0 then
  redis.call('DEL', KEYS[1], KEYS[2])
  redis.call('SREM', KEYS[3], ARGV[2])
end
return remaining
`.trim(),
  },

  /**
   * Atomically verify job existence + active lease ownership, write start metadata,
   * and return the full job hash in a single RTT (prevents ghost resurrection & lease clobber).
   * KEYS[1] = job hash
   * KEYS[2] = active list
   * KEYS[3] = active-leases hash
   * ARGV[1] = jobId
   * ARGV[2] = leaseToken
   * ARGV[3] = claimedAt (ms)
   * Returns: nil if job missing (orphan cleaned), 'LEASE_LOST' if lease token mismatched,
   *          or flat HGETALL array on success.
   */
  startJob: {
    name: 'startJob',
    numberOfKeys: 3,
    lua: `
local jobId = ARGV[1]
local leaseToken = ARGV[2]
local claimedAt = ARGV[3]

if redis.call('EXISTS', KEYS[1]) == 0 then
  redis.call('LREM', KEYS[2], 0, jobId)
  redis.call('HDEL', KEYS[3], jobId)
  return nil
end

local leaseVal = redis.call('HGET', KEYS[3], jobId)
if leaseVal then
  local sep = string.find(leaseVal, ':', 1, true)
  local currentToken = sep and string.sub(leaseVal, sep + 1) or leaseVal
  if currentToken ~= leaseToken then
    return 'LEASE_LOST'
  end
end

if redis.call('HGET', KEYS[1], 'cancelled') == '1' then
  return 'CANCELLED'
end

if redis.call('HEXISTS', KEYS[1], 'dependencyFailed') == 1 then
  return 'DEPENDENCY_FAILED'
end

local expiresAt = tonumber(redis.call('HGET', KEYS[1], 'expiresAt'))
if expiresAt and expiresAt > 0 and tonumber(claimedAt) > expiresAt then
  return 'EXPIRED'
end

redis.call('HSET', KEYS[1], 'processedOn', claimedAt, 'heartbeatAt', claimedAt, 'leaseToken', leaseToken)
return redis.call('HGETALL', KEYS[1])
`.trim(),
  },

  /**
   * Atomically pop up to batchSize pending job IDs from waiting, prioritized, and
   * optionally delayed collections without touching active or newly-enqueued jobs.
   * KEYS[1] = waiting list
   * KEYS[2] = prioritized zset
   * KEYS[3] = delayed zset
   * ARGV[1] = batchSize
   * ARGV[2] = includeDelayed ('1' or '0')
   * Returns: array of popped job IDs
   */
  drainBatch: {
    name: 'drainBatch',
    numberOfKeys: 3,
    lua: `
local limit = tonumber(ARGV[1])
if not limit or limit <= 0 then
  limit = 200
end
local includeDelayed = ARGV[2] == '1'
local popped = {}

local w = redis.call('LRANGE', KEYS[1], 0, limit - 1)
if #w > 0 then
  redis.call('LTRIM', KEYS[1], #w, -1)
  for i = 1, #w do
    table.insert(popped, w[i])
  end
end

local rem = limit - #popped
if rem > 0 then
  local p = redis.call('ZRANGE', KEYS[2], 0, rem - 1)
  if #p > 0 then
    redis.call('ZREM', KEYS[2], unpack(p))
    for i = 1, #p do
      table.insert(popped, p[i])
    end
  end
end

rem = limit - #popped
if includeDelayed and rem > 0 then
  local d = redis.call('ZRANGE', KEYS[3], 0, rem - 1)
  if #d > 0 then
    redis.call('ZREM', KEYS[3], unpack(d))
    for i = 1, #d do
      table.insert(popped, d[i])
    end
  end
end

return popped
`.trim(),
  },

  /**
   * Change the priority of a job that waits, is delayed or has open dependencies. Jobs that
   * run or are finished stay as they are.
   * KEYS[1] = prioritized zset
   * KEYS[2] = job hash
   * KEYS[3] = waiting list
   * KEYS[4] = delayed zset
   * KEYS[5] = delayed-priorities hash
   * KEYS[6] = dependency-wait set
   * KEYS[7] = priority sequence
   * ARGV[1] = jobId
   * ARGV[2] = priority to sort by ('' = none)
   * ARGV[3] = priority as given
   * ARGV[4] = updated options (JSON)
   * Returns: 1 if updated, 0 otherwise
   */
  updatePriority: {
    name: 'updatePriority',
    numberOfKeys: 7,
    lua: `
${ANNOUNCE}
${RANK}
local jobId = ARGV[1]
if redis.call('EXISTS', KEYS[2]) == 0 then
  return 0
end
if redis.call('ZREM', KEYS[1], jobId) == 1 or redis.call('LREM', KEYS[3], 0, jobId) > 0 then
  if ARGV[2] ~= '' then
    redis.call('ZADD', KEYS[1], rank(KEYS[7], ARGV[2]), jobId)
    scored(KEYS[1], jobId)
  else
    redis.call('RPUSH', KEYS[3], jobId)
    pushed(KEYS[3])
  end
elseif redis.call('ZSCORE', KEYS[4], jobId) then
  if ARGV[2] ~= '' then
    redis.call('HSET', KEYS[5], jobId, ARGV[2])
  else
    redis.call('HDEL', KEYS[5], jobId)
  end
elseif redis.call('SISMEMBER', KEYS[6], jobId) == 0 then
  return 0
end
redis.call('HSET', KEYS[2], 'opts', ARGV[4], 'priority', ARGV[3])
return 1
`.trim(),
  },

  /**
   * Atomically acquire a distributed lock AND increment its monotonic fencing token
   * with a bounded TTL so expired workers can never obtain higher fence tokens than live owners.
   * KEYS[1] = lockKey
   * KEYS[2] = fenceKey
   * ARGV[1] = token
   * ARGV[2] = durationMs
   * ARGV[3] = fenceTtlMs
   * Returns: positive fencingToken integer if acquired, 0 if already locked
   */
  lockAcquireWithFence: {
    name: 'lockAcquireWithFence',
    numberOfKeys: 2,
    lua: `
local ttl = math.max(1, math.floor(tonumber(ARGV[2]) or 1000))
local acquired = redis.call('SET', KEYS[1], ARGV[1], 'NX', 'PX', ttl)
if not acquired then
  return 0
end
local last = tonumber(redis.call('GET', KEYS[2])) or 0
local fence = math.max(last + 1, tonumber(ARGV[4]))
redis.call('SET', KEYS[2], string.format('%.0f', fence), 'PX', tonumber(ARGV[3]))
return fence
`.trim(),
  },

  /**
   * Atomically update a field on an existing job hash (eliminates TOCTOU ghost hashes).
   * KEYS[1] = job hash
   * ARGV[1] = field
   * ARGV[2] = value
   * Returns: 1 if updated, 0 if job hash does not exist
   */
  jobUpdateField: {
    name: 'jobUpdateField',
    numberOfKeys: 1,
    lua: `
if redis.call('EXISTS', KEYS[1]) == 0 then
  return 0
end
redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])
return 1
`.trim(),
  },

  /**
   * Atomically append a capped log line only if the job hash still exists.
   * KEYS[1] = job hash
   * KEYS[2] = logs list
   * ARGV[1] = log entry
   * ARGV[2] = maxLogs (0 = unbounded)
   * Returns: 1 if appended, 0 if job hash missing
   */
  jobLog: {
    name: 'jobLog',
    numberOfKeys: 2,
    lua: `
if redis.call('EXISTS', KEYS[1]) == 0 then
  return 0
end
redis.call('RPUSH', KEYS[2], ARGV[1])
local maxLogs = math.floor(tonumber(ARGV[2]) or 0)
if maxLogs > 0 then
  redis.call('LTRIM', KEYS[2], -maxLogs, -1)
end
return 1
`.trim(),
  },

  /**
   * Atomically inspect a job's current state in a single RTT.
   * KEYS[1] = active list
   * KEYS[2] = waiting list
   * KEYS[3] = prioritized zset
   * KEYS[4] = delayed zset
   * KEYS[5] = paused list
   * KEYS[6] = dependency-wait set
   * KEYS[7] = completed list
   * KEYS[8] = failed list
   * ARGV[1] = jobId
   * Returns: state string ('active' | 'waiting' | 'delayed' | 'paused' | 'dependency-wait' | 'completed' | 'failed' | 'unknown')
   */
  jobGetState: {
    name: 'jobGetState',
    numberOfKeys: 8,
    lua: `
local id = ARGV[1]
if redis.call('LPOS', KEYS[1], id) then
  return 'active'
end
if redis.call('LPOS', KEYS[2], id) or redis.call('ZSCORE', KEYS[3], id) then
  return 'waiting'
end
if redis.call('ZSCORE', KEYS[4], id) then
  return 'delayed'
end
if redis.call('LPOS', KEYS[5], id) then
  return 'paused'
end
if redis.call('SISMEMBER', KEYS[6], id) == 1 then
  return 'blocked'
end
if redis.call('LPOS', KEYS[7], id) then
  return 'completed'
end
if redis.call('LPOS', KEYS[8], id) then
  return 'failed'
end
return 'unknown'
`.trim(),
  },

  /**
   * Count the outcome of a job in its Bus.batch(), once per job: finish the batch after the last
   * one, or cancel it when too many failed. If jobs of the batch are held back to limit its
   * concurrency, each outcome makes one more of them due; it stays in the list and in the due set
   * until it was really added to its queue.
   * KEYS[1] = batch hash
   * KEYS[2] = ids of the failed jobs
   * KEYS[3] = list of the jobs that are held back
   * KEYS[4] = ids of the counted jobs
   * KEYS[5] = due set of the queue
   * ARGV[1] = jobId
   * ARGV[2] = failed ('1' or '0')
   * ARGV[3] = now (ms)
   * ARGV[4] = batch id
   * Returns: { -1 } if the batch does not exist, { 0 } if the job was counted before,
   *   { 1 } or { 1, job that is due, its index }
   */
  busBatchRecordOutcome: {
    name: 'busBatchRecordOutcome',
    numberOfKeys: 5,
    lua: `
if redis.call('EXISTS', KEYS[1]) == 0 then
  return { -1 }
end
local jobId = ARGV[1]
local failed = ARGV[2] == '1'
if redis.call('SADD', KEYS[4], jobId) == 0 then
  return { 0 }
end
if failed then
  redis.call('SADD', KEYS[2], jobId)
end
local ttl = redis.call('PTTL', KEYS[1])
if ttl > 0 then
  redis.call('PEXPIRE', KEYS[4], ttl)
  redis.call('PEXPIRE', KEYS[2], ttl)
end

local processedJobs = redis.call('HINCRBY', KEYS[1], 'processedJobs', 1)
local failedJobs = redis.call('HINCRBY', KEYS[1], 'failedJobs', failed and 1 or 0)
if redis.call('HEXISTS', KEYS[1], 'finishedAt') == 1 then
  return { 1 }
end

local totalJobs = tonumber(redis.call('HGET', KEYS[1], 'totalJobs')) or 0
local allowFailures = redis.call('HGET', KEYS[1], 'allowFailures') == '1'
local allowedFailures = tonumber(redis.call('HGET', KEYS[1], 'allowedFailures') or '')
if failed and (not allowFailures or (allowedFailures and failedJobs > allowedFailures)) then
  redis.call('HSET', KEYS[1], 'status', 'cancelled', 'cancelledAt', ARGV[3], 'finishedAt', ARGV[3])
  redis.call('DEL', KEYS[3])
  return { 1 }
end
if processedJobs >= totalJobs then
  redis.call('HSET', KEYS[1], 'status', 'completed', 'finishedAt', ARGV[3])
  redis.call('DEL', KEYS[3])
  return { 1 }
end

redis.call('HSET', KEYS[1], 'status', 'active')
local index = processedJobs - 1
local nextJob = redis.call('LINDEX', KEYS[3], index)
if not nextJob then
  return { 1 }
end
redis.call('SADD', KEYS[5], ARGV[4] .. ':' .. string.format('%d', index))
return { 1, nextJob, index }
`.trim(),
  },

  /**
   * Cancel a Bus.batch() that has not finished. Jobs that are held back are never added.
   * KEYS[1] = batch hash
   * KEYS[2] = list of the jobs that are held back
   * ARGV[1] = now (ms)
   * Returns: 1 if it was cancelled, 0 otherwise
   */
  busBatchCancel: {
    name: 'busBatchCancel',
    numberOfKeys: 2,
    lua: `
if redis.call('EXISTS', KEYS[1]) == 0 or redis.call('HEXISTS', KEYS[1], 'finishedAt') == 1 then
  return 0
end
redis.call('HSET', KEYS[1], 'status', 'cancelled', 'cancelledAt', ARGV[1], 'finishedAt', ARGV[1])
redis.call('DEL', KEYS[2])
return 1
`.trim(),
  },

  /**
   * Atomically deduplicate, push a jobId to a DLQ list, and enforce optional maxSize cap,
   * returning any evicted jobIds so the caller can delete their hashes cleanly.
   * KEYS[1] = dlq list key
   * ARGV[1] = jobId
   * ARGV[2] = maxSize (0 = unbounded)
   * Returns: array of evicted jobIds
   */
  dlqPushWithCap: {
    name: 'dlqPushWithCap',
    numberOfKeys: 1,
    lua: `
local jobId = ARGV[1]
local cap = math.floor(tonumber(ARGV[2]) or 0)
redis.call('LREM', KEYS[1], 0, jobId)
redis.call('LPUSH', KEYS[1], jobId)
if cap > 0 then
  local evicted = redis.call('LRANGE', KEYS[1], cap, -1)
  if #evicted > 0 then
    redis.call('LTRIM', KEYS[1], 0, cap - 1)
    return evicted
  end
end
return {}
`.trim(),
  },

  /**
   * Carry over the pause flag of bun-queue 0.1.10 and older. They kept it as a
   * string under the key that now lists individually paused jobs, where it does
   * not pause the queue and makes every list command on that key fail.
   * KEYS[1] = paused
   * KEYS[2] = meta:paused
   * Returns: 1 when a flag was carried over, 0 otherwise
   */
  adoptLegacyPause: {
    name: 'adoptLegacyPause',
    numberOfKeys: 2,
    lua: `
if redis.call('TYPE', KEYS[1]).ok ~= 'string' then
  return 0
end
redis.call('DEL', KEYS[1])
redis.call('SET', KEYS[2], '1')
return 1
`.trim(),
  },
}

export const BUNDLED_SCRIPTS: Record<ScriptName, BundledScript> = SCRIPTS_MAP
