# Conditional Operations

Generic single-key operations for application-owned Valkey values.

## `unlinkIfValueMatches(key, expectedValue, options?)`

```ts
unlinkIfValueMatches(
  key: string,
  expectedValue: string,
  options?: { client?: GlideClient },
): Promise<boolean>
```

Atomically reads and unlinks one key using a Lua script.

- Returns `true` only when the stored string matched `expectedValue` and was unlinked.
- Returns `false` when the key is absent or its value changed.
- Accepts an empty expected value, but the key must be non-empty.
- Throws Valkey/client errors and unexpected script responses.
- Defaults to the package cache client.

## `pexpireIfValueMatches(key, expectedValue, ttlMs, options?)`

Atomically sets a millisecond TTL only when the stored string matches `expectedValue`. Returns
`true` when the TTL was set and `false` when the key is absent or changed. `ttlMs` must be a
positive safe integer. Defaults to the package cache client.

## `extendCooldown(key, ttlMs, options?)`

```ts
extendCooldown(key: string, ttlMs: number, options?: { client?: GlideClient }): Promise<number>
```

Starts a cooldown that several workers share, such as a provider's `Retry-After`, or lengthens the
running one. A plain `SET … PX` would let a late, shorter answer end a longer cooldown early.

- Returns the milliseconds left after the call: `ttlMs`, or the longer time that was already left.
- A key without an expiry is replaced, so a stray `SET` cannot hold the cooldown forever.
- The stored value is a marker. Read the cooldown with `PTTL`.
- `ttlMs` must be a positive safe integer, and the key must be non-empty.
- Throws Valkey/client errors and unexpected script responses.
- Defaults to the package cache client.

The helpers are single-key and Redis Cluster safe. Callers own key naming and any hash tags needed
to colocate this key with other application operations.
