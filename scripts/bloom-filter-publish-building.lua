-- Clear the expiry of a rebuilt bloom filter and rename it over the live key.
-- RENAME carries the expiry of the source key, so without PERSIST the live filter would expire.
-- PERSIST runs first: if it is refused, the live key has not changed yet.
-- This script is write-only and must be executed using the write client.
-- KEYS[1] = building key
-- KEYS[2] = live key
redis.call('PERSIST', KEYS[1])
return redis.call('RENAME', KEYS[1], KEYS[2])
