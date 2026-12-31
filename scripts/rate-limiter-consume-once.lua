-- Rate limiter charge that a retry with the same charge ID does not repeat
-- KEYS[1]: the sorted set key
-- ARGV[1]: TTL in seconds
-- ARGV[2]: threshold (refused when count + 1 >= threshold)
-- ARGV[3]: charge ID
-- ARGV[4]: '1' to record a refusal, so that a retry is refused too
-- Returns { limited (0/1), retryAfterMs, count, replayed (0/1), recorded (0/1) }
--   count includes the member this call added, if any
-- Uses server time to avoid client clock skew

assert(#ARGV == 4, 'ARGV length mismatch: expected ttl, threshold, charge ID, record-refusal flag')

local key = KEYS[1]
local ttl = tonumber(ARGV[1])
-- Counts are integers, so count >= threshold is the same as count >= ceil(threshold)
local threshold = math.ceil(tonumber(ARGV[2]))
local allowedMember = 'allowed:' .. ARGV[3]
local refusedMember = 'refused:' .. ARGV[3]
local recordRefusal = ARGV[4] == '1'
local currentTime = redis.call('TIME')
local now = tonumber(currentTime[1]) * 1000 + tonumber(currentTime[2]) / 1000
local ttlMs = ttl * 1000
local minScore = now - ttlMs

redis.call('ZREMRANGEBYSCORE', key, '-inf', minScore)
local count = redis.call('ZCOUNT', key, '(' .. minScore, now)

if redis.call('ZSCORE', key, allowedMember) then
  return { 0, 0, count, 1, 0 }
end
local refusedAt = redis.call('ZSCORE', key, refusedMember)
if refusedAt then
  return { 1, math.ceil(tonumber(refusedAt) + ttlMs - now), count, 1, 0 }
end

if count + 1 < threshold then
  redis.call('ZADD', key, now, allowedMember)
  redis.call('EXPIRE', key, ttl)
  return { 0, 0, count + 1, 0, 1 }
end

if recordRefusal then
  redis.call('ZADD', key, now, refusedMember)
  redis.call('EXPIRE', key, ttl)
  -- This charge ID stays refused until its own entry expires
  return { 1, ttlMs, count + 1, 0, 1 }
end

local wait = ttlMs
if threshold > 1 then
  -- The (count - threshold + 2)-th oldest entry must expire before one more fits
  local rank = count - threshold + 1
  local entry = redis.call('ZRANGE', key, rank, rank, 'WITHSCORES')
  wait = math.ceil(tonumber(entry[2]) + ttlMs - now)
end
return { 1, wait, count, 0, 0 }
