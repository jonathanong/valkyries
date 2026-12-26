-- Return a hash field, storing the given value first when the field is absent.
-- KEYS[1]: hash key
-- ARGV[1]: field name
-- ARGV[2]: value to store when the field is absent

redis.call('HSETNX', KEYS[1], ARGV[1], ARGV[2])
return redis.call('HGET', KEYS[1], ARGV[1])
