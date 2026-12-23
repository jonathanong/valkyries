-- Dynamic config fill-missing-fields operation
-- KEYS[1]: hash key
-- ARGV[1,3,5,...]: field names
-- ARGV[2,4,6,...]: field values
-- Sets and publishes each field that is not in the hash yet, and returns the stored value of every given field.
-- A field that another writer set first keeps that value.

assert(#ARGV > 0 and #ARGV % 2 == 0, 'ARGV must contain field/value pairs')

local names = {}
for i = 1, #ARGV, 2 do
  if redis.call('HSETNX', KEYS[1], ARGV[i], ARGV[i + 1]) == 1 then
    redis.call('PUBLISH', KEYS[1] .. ':' .. ARGV[i], ARGV[i + 1])
  end
  names[#names + 1] = ARGV[i]
end

return redis.call('HMGET', KEYS[1], unpack(names))
