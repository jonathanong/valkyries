-- Rate limiter all-or-nothing consume across windows with their own TTL and threshold
-- KEYS[1..N]: the sorted set keys, all different
-- ARGV[1]: random base string; members are base-keyIndex
-- ARGV[2..]: pairs of ttl seconds, threshold per key (refused when count + 1 >= threshold)
-- Returns { limited (0/1), retryAfterMs, count1, ..., countN }
--   limited: counts are pre-call counts and nothing is added to any key
--   not limited: counts are post-add counts
-- Uses server time to avoid client clock skew

assert((#ARGV - 1) == (#KEYS * 2), 'ARGV length mismatch: expected base + 2 args per key')

local base = ARGV[1]
local currentTime = redis.call('TIME')
local now = tonumber(currentTime[1]) * 1000 + tonumber(currentTime[2]) / 1000
local response = { 0, 0 }

for i, key in ipairs(KEYS) do
  local ttlMs = tonumber(ARGV[i * 2]) * 1000
  -- Counts are integers, so count >= threshold is the same as count >= ceil(threshold)
  local threshold = math.ceil(tonumber(ARGV[i * 2 + 1]))
  local minScore = now - ttlMs

  redis.call('ZREMRANGEBYSCORE', key, '-inf', minScore)
  local count = redis.call('ZCOUNT', key, '(' .. minScore, now)
  response[i + 2] = count

  if count + 1 >= threshold then
    local wait = ttlMs
    if threshold > 1 then
      -- The (count - threshold + 2)-th oldest entry must expire before one more fits
      local rank = count - threshold + 1
      local entry = redis.call('ZRANGE', key, rank, rank, 'WITHSCORES')
      wait = math.ceil(tonumber(entry[2]) + ttlMs - now)
    end
    response[1] = 1
    response[2] = math.max(response[2], wait)
  end
end

if response[1] == 1 then
  return response
end

for i, key in ipairs(KEYS) do
  redis.call('ZADD', key, now, base .. '-' .. i)
  redis.call('EXPIRE', key, ARGV[i * 2])
  response[i + 2] = response[i + 2] + 1
end

return response
