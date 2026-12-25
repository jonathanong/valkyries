-- KEYS[1] is the hash. Use the same primary-routed script for reconciliation
-- because ordinary reads may be routed to a replica.
if ARGV[1] == 'read' then
  return redis.call('HMGET', KEYS[1], unpack(ARGV, 2))
end

-- Comparison count, (field, presence, raw value) triples, then write pairs.
local count = tonumber(ARGV[1])
assert(count and count > 0 and count % 1 == 0, 'expected fields are required')
local firstWrite = 2 + 3 * count
assert(firstWrite < #ARGV and (#ARGV - firstWrite + 1) % 2 == 0, 'field/value pairs are required')

local current = {}
local changed = false
for i = 2, firstWrite - 1, 3 do
  local value = redis.call('HGET', KEYS[1], ARGV[i])
  -- Lua false becomes a null array entry, distinct from an empty string.
  current[#current + 1] = value
  local expected = ARGV[i + 1] == '1' and ARGV[i + 2]
  if value ~= expected then
    changed = true
  end
end
if changed then return current end

redis.call('HSET', KEYS[1], unpack(ARGV, firstWrite))
local markers = {}
for i = firstWrite, #ARGV, 2 do
  markers[#markers + 1] = '__no-saved-value:' .. ARGV[i]
  redis.call('PUBLISH', KEYS[1] .. ':' .. ARGV[i], ARGV[i + 1])
end
redis.call('HDEL', KEYS[1], unpack(markers))
return 1
