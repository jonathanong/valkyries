-- Rename a rebuilt bloom filter over the live key and clear the building key's expiry.
-- RENAME carries the expiry of the source key, so without PERSIST the live filter would expire.
-- This script is write-only and must be executed using the write client.
-- KEYS[1] = building key
-- KEYS[2] = live key
redis.call('RENAME', KEYS[1], KEYS[2])
return redis.call('PERSIST', KEYS[2])
