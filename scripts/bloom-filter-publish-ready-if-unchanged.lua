-- Publish ready markers only when the guard still holds the value read before the rebuild.
-- This script must be executed using the write client.
-- KEYS[1] = guard key: a rebuild token that a failed add unlinks, or a generation that a change bumps
-- KEYS[2..n] = ready marker keys
-- ARGV[1] = expected guard value ('0' for an absent guard)
-- ARGV[2] = ready marker value
-- ARGV[3] = ready marker TTL in seconds, or '0' for none
-- ARGV[4] = '1' to unlink the guard once the markers are published
-- Returns: 1 when the markers are published, 0 otherwise.
local guard = redis.call('GET', KEYS[1])
if not guard then
  guard = '0'
end

if guard ~= ARGV[1] then
  return 0
end

for index = 2, #KEYS do
  if ARGV[3] == '0' then
    redis.call('SET', KEYS[index], ARGV[2])
  else
    redis.call('SET', KEYS[index], ARGV[2], 'EX', ARGV[3])
  end
end

if ARGV[4] == '1' then
  redis.call('UNLINK', KEYS[1])
end

return 1
