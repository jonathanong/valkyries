# Cache

`ValkeyCache` provides read-through helpers around Valkey keys named:

```txt
cache:{prefix}:{serializedKey}
```

Supported modes:

- `json` stores JSON values and is the default.
- `text` stores strings only.
- `buffer` stores `Buffer` values only.

Values larger than 2 KiB are gzip-compressed. Null results are cached with `nullTtlSeconds`, defaulting to `ttlSeconds / 60` with a minimum of 1 second.

`cacheGetByAny()` and `cacheGetByAnyBatch()` protect against stale miss writes by setting short-lived invalidation markers during delete operations.

Optional Bloom filter integration can skip authoritative-store calls for definite misses. If the Bloom filter is unavailable or not ready, cache reads fall back to the normal miss path.

## Import

```ts
import { ValkeyCache } from "valkyries";
```

or:

```ts
import { ValkeyCache } from "valkyries/cache";
```

## Constructor

```ts
const cache = new ValkeyCache({ prefix: "users", ttlSeconds: 300 });
```

```ts
type ValkeyCacheOptions<K = string> = {
  prefix: string;
  ttlSeconds: number;
  nullTtlSeconds?: number;
  mode?: "json" | "text" | "buffer";
  staleTtlAge?: number;
  staleRefresh?: boolean;
  runBackgroundRefresh?: (refresh: () => Promise<void>) => Promise<void>;
  bloomFilter?: ValkeyBloomFilter;
  bloomFilterEnabled?: () => boolean;
  client?: GlideClient;
  keySerializer?: (key: K) => string;
};
```

For non-string keys, `keySerializer` is required.

- `prefix`: namespace for this cache.
- `ttlSeconds`: TTL for non-null values.
- `nullTtlSeconds`: TTL for cached nulls. Defaults to `Math.max(1, Math.floor(ttlSeconds / 60))`.
- `mode`: serialization mode. Defaults to `json`.
- `staleTtlAge`: refresh-ahead threshold from `0` to `1`. Defaults to `0.9`.
- `staleRefresh`: set to `false` to return stale hits without background refresh-ahead. Defaults to `true`.
- `runBackgroundRefresh`: wraps every detached background refresh. See [Background refresh context](#background-refresh-context). Defaults to `(refresh) => refresh()`.
- `bloomFilter`: optional negative-lookup Bloom filter.
- `bloomFilterEnabled`: optional per-call gate for Bloom filter checks.
- `client`: optional `@valkey/valkey-glide` client. Defaults to the package cache client.
- `keySerializer`: converts keys to strings before trimming and lowercasing.

The constructor throws when `prefix` is empty, `ttlSeconds` is not positive, `staleTtlAge` is outside `0..1`, or `runBackgroundRefresh` is not a function.

### Background refresh context

Stale hits in `cacheGetByAny` and `cacheGetByAnyBatch` start a refresh that the read does not await. By default that refresh inherits the caller's async context, so request-scoped `AsyncLocalStorage` state such as a per-request query profiler also sees the refresh's fetch calls. `runBackgroundRefresh` is called once for each detached refresh, with a function that runs it, so you can choose its context:

```ts
const requestContext = new AsyncLocalStorage<RequestStore>();

const cache = new ValkeyCache({
  prefix: "users",
  ttlSeconds: 300,
  runBackgroundRefresh: (refresh) => requestContext.exit(refresh),
});
```

- Only detached refreshes go through the wrapper. Fetches the read awaits, such as cold misses, and write-backs of miss results run in the caller's context.
- valkyries never clears or replaces async context itself; the wrapper decides.
- The wrapper is called synchronously on the read path. Call `refresh` and return its promise. `refresh` runs the refresh at most once, reports refresh errors through `setValkeyErrorHandler()`, and always resolves.
- If the wrapper throws or rejects, the error is also reported through `setValkeyErrorHandler()`. The read still resolves, and the keys become eligible for refresh again on the next stale hit.

## `cacheGetByAny(fn)`

```ts
cache.cacheGetByAny<T>(
  fn: (key: K) => Promise<T | null | undefined>,
): (key: K) => Promise<T | null>
```

Returns a read-through single-key cache wrapper.

Behavior:

- Invalid, null, undefined, or empty serialized keys return `null`.
- Cache hits return the decoded value.
- Cached nulls return `null` without calling `fn`.
- Misses call `fn(key)`.
- `undefined` from `fn` is normalized to `null`.
- Miss results are written asynchronously when no invalidation marker is present.
- Stale hits can trigger asynchronous refresh-ahead.
- Concurrent misses for the same key share one `fn(key)` call. See [Shared loads](#shared-loads).

### Shared loads

When several callers miss the same serialized key on one `ValkeyCache` instance, the first runs `fn(key)` and the others wait for its result. The load is shared by key, not by `fn`, so every function wrapped by one instance must return the same value for a key.

- The load stops being shared once it settles. A rejection reaches every waiter and is not cached.
- Waiters receive the same object. Copy it before changing it.
- `fn` runs in the first caller's async context. If it uses that caller's `AbortSignal`, aborting it rejects every waiter.
- Give `fn` a timeout. While a load hangs, misses for its key in the next 60 seconds wait for it too.
- `fn` must not read its own key through the same instance's `cacheGetByAny`: it would wait for itself.
- A call made after `delete()` or `ValkeyCache.deleteFromCaches()` resolves never joins a load that started before it, also when another process made the delete. Deletes made by processes still running valkyries 0.18.0 or older are the exception: they all write the same marker, so two of them within 60 seconds cannot be told apart. A delete made by another process is also missed if Valkey evicts its marker, which lives for 60 seconds, before that time.
- `invalidate()` and `ValkeyCache.invalidateMany()` do the same within their own process only. They write no marker, so a call in another process can still join a load that was already running there.
- When the Valkey read fails and `fallbackOnReadError` is on, the fallback calls share a load too, so a Valkey outage does not send every request to the source. These callers cannot see deletes made by other processes, so they can receive a value read just before one. Deletes made through the same instance still apply.
- `cacheGetByAnyBatch()` and stale refreshes neither join nor start a shared load.
- Loads are not shared between processes or instances.

## `cacheGetByAnyBatch(batchFn)`

```ts
cache.cacheGetByAnyBatch<T>(
  batchFn: (keys: K[]) => Promise<Array<T | null | undefined>>,
): (keys: K[]) => Promise<Array<T | null>>
```

Returns a read-through batch cache wrapper.

Behavior:

- Input order and length are preserved.
- Invalid keys return `null` in their original output positions.
- Duplicate serialized keys are fetched once and scattered back to every duplicate position.
- `batchFn` is called only for real misses.
- `batchFn` must return an array with exactly the same length as its input.
- `undefined` values are normalized to `null`.
- Fetched values are written asynchronously when no invalidation marker is present.
- Stale hits can trigger asynchronous batch refresh-ahead.

## `get(key)`

```ts
cache.get(key: K): Promise<string | Buffer | Record<string, unknown> | null>
```

Reads a cache entry directly without calling a fallback function. Returns `null` for misses, invalid keys, cached nulls, and Bloom-filter negative lookups.

## `getBatch(keys)`

```ts
cache.getBatch(keys: K[]): Promise<Array<string | Buffer | Record<string, unknown> | null>>
```

Reads multiple cache entries directly. Output order and length match the input.

## `set(key, value, ttl?)`

```ts
cache.set(key: K, value: unknown, ttl?: number): Promise<void>
```

Writes a value directly.

- Positive `ttl` overrides the cache TTL for this entry.
- `null` and `undefined` values use `nullTtlSeconds`.
- Invalid keys are ignored.
- In `text` mode, `value` must be a string.
- In `buffer` mode, `value` must be a `Buffer`.

## `setBatch(entries)`

```ts
cache.setBatch(
  entries: Array<{ key: K; value: unknown; ttl?: number }>,
): Promise<void>
```

Writes multiple values directly using a Valkey batch.

## `refreshById(aliases, fetchByKey)`

```ts
cache.refreshById<T>(
  aliases: K[],
  fetchByKey: (key: K) => Promise<T | null | undefined>,
): Promise<T | null>
```

Fetches fresh data once using the first valid alias, then writes the result to every valid alias. Use this when one entity can be addressed by several cache keys.

## `delete(...keys)`

```ts
cache.delete(...keys: K[]): Promise<number>
```

Deletes cache entries and writes short-lived invalidation markers so in-flight read-through writes do not repopulate stale data.

## `ValkeyCache.deleteFromCaches(entries)`

```ts
ValkeyCache.deleteFromCaches([
  { cache: usersPrivateCache, keys: userKeys },
  { cache: usersPublicCache, keys: userKeys },
]): Promise<number>
```

Deletes entries from multiple cache instances while preserving the same invalidation-marker protection as `delete(...keys)`.

Behavior:

- Invalid keys are filtered through each cache instance's serializer.
- Entries sharing the same Valkey client are deleted with one script call.
- Entries using different clients are grouped by client.
- `cache:delete` events are emitted per cache prefix.
- The returned count is the sum of deleted cache keys.

## `invalidateCacheGetByAny(...keys)`

```ts
cache.invalidateCacheGetByAny(...keys: K[]): Promise<number>
```

Alias for `delete(...keys)`.

## `invalidate()`

```ts
cache.invalidate(): Promise<void>
```

Deletes every cache key for this cache prefix.

## `ValkeyCache.invalidate(prefix, client?)`

```ts
ValkeyCache.invalidate(prefix: string, client?: GlideClient): Promise<void>
```

Deletes every cache key for `prefix`. Passing an empty prefix invalidates all cache namespaces visible to the client.

## `ValkeyCache.invalidateMany(prefixes, client?)`

```ts
ValkeyCache.invalidateMany(
  prefixes: readonly string[],
  client?: GlideClient,
): Promise<void>
```

Deletes every cache key for the supplied prefixes with one cursor scan. Duplicate prefixes are
ignored, an empty list is a no-op, and an empty prefix invalidates all cache namespaces visible to
the client.

## `getKey(key)`

```ts
cache.getKey(key: K): string
```

Returns the Valkey cache key for a logical key. Throws when the logical key serializes to an invalid cache key.

## Events

The cache emits:

- `cache:call` with cache name, batch flag, hit/miss/bloom-miss counts, and duration.
- `cache:hit` with `{ cacheName, keys, count }`.
- `cache:miss` with `{ cacheName, keys, count }`.
- `cache:bloom-miss` with `{ cacheName, keys, count }`.
- `cache:set` with `{ cacheName, keys }`.
- `cache:set-skipped` with `{ cacheName, keys }`.
- `cache:delete` with `{ cacheName, keys }`.
- `cache:invalidate` with `{ cacheName }`.
