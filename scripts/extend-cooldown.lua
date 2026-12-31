-- Set a marker key's TTL without ever shortening the one it has.
-- KEYS[1]: cooldown key
-- ARGV[1]: cooldown duration in milliseconds
-- Returns the milliseconds left after the call.
-- A key without an expiry (PTTL -1) is replaced, so a stray SET cannot hold the cooldown forever.

local ttlMs = tonumber(ARGV[1])
local remainingMs = redis.call('PTTL', KEYS[1])
if remainingMs >= ttlMs then
  return remainingMs
end
redis.call('SET', KEYS[1], '1', 'PX', ARGV[1])
return ttlMs
