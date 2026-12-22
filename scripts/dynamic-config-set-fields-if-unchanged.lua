-- KEYS[1] is the hash. ARGV starts with the comparison count, then
-- (field, type, expected, default) groups followed by (field, value) writes.
local count = tonumber(ARGV[1])
assert(count and count > 0 and count % 1 == 0, 'expected fields are required')
local firstWrite = 2 + 4 * count
assert(firstWrite < #ARGV and #ARGV % 2 == 1, 'field/value pairs are required')

local function matches(value, kind, expected)
  if value == expected then return true end
  if kind == 'string' then return false end
  -- Lua's %s only covers ASCII. Map the remaining UTF-8 whitespace
  -- accepted by JavaScript trim() to spaces before trimming the ends.
  if string.find(value, '[\128-\255]') then
    value = string.gsub(value, '\194\160', ' ')
    value = string.gsub(value, '\225\154\128', ' ')
    value = string.gsub(value, '\226\128[\128-\138\168\169\175]', ' ')
    value = string.gsub(value, '\226\129\159', ' ')
    value = string.gsub(value, '\227\128\128', ' ')
    value = string.gsub(value, '\239\187\191', ' ')
  end
  local normalized = string.lower(string.match(value, '^%s*(.-)%s*$'))
  if kind == 'boolean' then
    if expected == '1' then return normalized == 'true' or normalized == '1' end
    return normalized == 'false' or normalized == '0'
  end
  -- Number() also accepts binary and octal literals.
  if string.match(normalized, '^0b[01]+$') then
    return tonumber(string.sub(normalized, 3), 2) == tonumber(expected)
  end
  if string.match(normalized, '^0o[0-7]+$') then
    return tonumber(string.sub(normalized, 3), 8) == tonumber(expected)
  end
  return tonumber(normalized) == tonumber(expected)
end

local current = {}
local changed = false
for i = 2, firstWrite - 1, 4 do
  local value = redis.call('HGET', KEYS[1], ARGV[i]) or ARGV[i + 3]
  current[#current + 1] = value
  if not matches(value, ARGV[i + 1], ARGV[i + 2]) then
    changed = true
  end
end
if changed then return current end

redis.call('HSET', KEYS[1], unpack(ARGV, firstWrite))
for i = firstWrite, #ARGV, 2 do
  redis.call('PUBLISH', KEYS[1] .. ':' .. ARGV[i], ARGV[i + 1])
end
return 1
