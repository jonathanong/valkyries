-- Atomically delete cache keys and record short-lived invalidation markers.
-- KEYS[1..n] = cache keys
-- KEYS[n+1..2n] = invalidation marker keys matching each cache key
-- ARGV[1] = number of cache keys
-- ARGV[2] = invalidation marker TTL in seconds
-- ARGV[3] = token unique to this invalidation, stored as the marker value
if #KEYS == 0 then
  return 0
end

local keyCount = tonumber(ARGV[1])
local invalidationTtl = tonumber(ARGV[2])
local invalidationToken = ARGV[3]
if keyCount == nil or invalidationTtl == nil or invalidationToken == nil then
  error('cache-delete-with-invalidation: key count, invalidation TTL and token are required')
end
if keyCount == 0 then
  return 0
end
if #KEYS ~= keyCount * 2 then
  error('cache-delete-with-invalidation: expected cache keys followed by invalidation keys')
end

local cacheKeys = {}
for i = 1, keyCount do
  cacheKeys[i] = KEYS[i]
  local invalidationKey = KEYS[keyCount + i]
  redis.call('SET', invalidationKey, invalidationToken, 'EX', invalidationTtl)
end

return redis.call('UNLINK', unpack(cacheKeys))
