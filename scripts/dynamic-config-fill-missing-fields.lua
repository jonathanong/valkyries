-- Dynamic config fill-missing-fields operation
-- KEYS[1]: hash key
-- ARGV: (field name, field type, presence, value) groups. Presence '1' means a saved value.
-- Sets and publishes each saved value whose field is not in the hash yet. A field that has no
-- saved value and is not in the hash gets a marker instead, so that it is not loaded again.
-- A field that another writer set first keeps that value.
-- Returns the stored value of every given field, or null for a field that is not stored.

assert(#ARGV > 0 and #ARGV % 4 == 0, 'ARGV must contain field/type/presence/value groups')

local values = {}
for i = 1, #ARGV, 4 do
  local field = ARGV[i]
  local marker = '__no-saved-value:' .. field
  if ARGV[i + 2] == '1' then
    if redis.call('HSETNX', KEYS[1], field, ARGV[i + 3]) == 1 then
      redis.call('PUBLISH', KEYS[1] .. ':' .. field, ARGV[i + 3])
    end
    redis.call('HDEL', KEYS[1], marker)
  elseif redis.call('HEXISTS', KEYS[1], field) == 0 then
    redis.call('HSET', KEYS[1], marker, ARGV[i + 1])
  end
  values[#values + 1] = redis.call('HGET', KEYS[1], field)
end

return values
