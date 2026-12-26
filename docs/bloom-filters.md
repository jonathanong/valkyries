# Bloom Filters

`ValkeyBloomFilter` wraps `BF.RESERVE`, `BF.MADD`, `BF.EXISTS`, and `BF.MEXISTS` with ready-key and zero-downtime rebuild helpers.

Important behavior:

- `exists()` and `mexists()` return `null` when the filter key is missing.
- `existsIfReady()` and `mexistsIfReady()` also require an external ready marker.
- `add()` writes to the live key and to the building key when a rebuild is active.
- `rebuildFromStream()` builds under `bloom-filter:{name}:building` and renames it over the live key.
- The building key expires, so a rebuild that dies does not leave it behind. The live key never inherits that expiry.

Large Lua-backed calls are clamped to `LUA_UNPACK_BATCH_SIZE` to avoid Valkey Lua argument limits.

## Import

```ts
import { ValkeyBloomFilter } from "valkyries";
```

or:

```ts
import { ValkeyBloomFilter } from "valkyries/bloom-filter";
```

## Constructor

```ts
const filter = new ValkeyBloomFilter({
  name: "users",
  capacity: 1_000_000,
  errorRate: 0.01,
});
```

```ts
type ValkeyBloomFilterOptions = {
  name: string;
  capacity: number;
  errorRate: number;
  batchSize?: number;
  concurrencyLimit?: number;
  expansionRate?: number;
  buildingKeyTtlSeconds?: number;
  inflightRetryAttempts?: number;
  inflightRetryDelayMs?: number;
  client?: GlideClient;
};
```

- `name`: filter namespace. The live key is `bloom-filter:${name}`.
- `capacity`: expected item count.
- `errorRate`: target false-positive rate between `0` and `1`.
- `batchSize`: write/read chunk size. Defaults to `10_000`; Lua paths clamp large chunks internally.
- `concurrencyLimit`: maximum number of write chunks in flight at once. Defaults to `16`.
- `expansionRate`: Bloom filter expansion rate. Defaults to `2`.
- `buildingKeyTtlSeconds`: TTL of the building key. Defaults to `86_400` (1 day). It must exceed the longest rebuild: a rebuild that outlives it fails instead of publishing a partial filter.
- `inflightRetryAttempts`: maximum attempts for a locally rejected, saturated Valkey request. Defaults to `VALKEY_INFLIGHT_RETRY_ATTEMPTS` or `3`.
- `inflightRetryDelayMs`: minimum delay between saturation retry attempts. Defaults to `VALKEY_INFLIGHT_RETRY_DELAY_MS` or `1000`; actual retry delays are jittered up to five times this value.
- `client`: optional `@valkey/valkey-glide` client. Defaults to the package cache client.

The constructor throws when `name` is empty, `capacity` is not positive, `errorRate` is not between `0` and `1`, `expansionRate` is not positive, `batchSize` is not positive, `concurrencyLimit` is not positive, or `buildingKeyTtlSeconds` is not a positive integer.

## `ensureExists(capacity?)`

```ts
filter.ensureExists(capacity?: number): Promise<void>
```

Creates the live Bloom filter when it does not already exist. `capacity` overrides the configured capacity for this call.

## `exists(item)`

```ts
filter.exists(item: string): Promise<boolean | null>
```

Checks one item.

- `true`: the item may exist.
- `false`: the item definitely does not exist.
- `null`: the filter is missing; callers should fall back to the authoritative store.

## `mexists(items)`

```ts
filter.mexists(items: string[]): Promise<Array<boolean | null>>
```

Checks multiple items. Output order and length match input.

## `existsIfReady(readyKey, item)`

```ts
filter.existsIfReady(readyKey: string, item: string): Promise<boolean | null>
```

Checks one item only when both the ready marker and live filter exist. Returns `null` when either key is absent.

## `mexistsIfReady(readyKey, items)`

```ts
filter.mexistsIfReady(
  readyKey: string,
  items: string[],
): Promise<Array<boolean | null>>
```

Batch version of `existsIfReady`.

## `add(items)`

```ts
filter.add(items: string[]): Promise<void>
```

Adds items in chunks. Errors are routed to the configured Valkey error handler.

If neither the live key nor the building key exists, this is a no-op to avoid auto-creating an undersized filter.

## `addOrThrow(items)`

```ts
filter.addOrThrow(items: string[]): Promise<void>
```

Same write path as `add()`, but propagates write errors.

## `addStream(batches)`

```ts
filter.addStream(batches: AsyncIterable<string[]>): Promise<void>
```

Adds streamed batches and propagates errors.

## `rebuild(items)`

```ts
filter.rebuild(items: string[]): Promise<void>
```

Rebuilds from a complete list using a building key and atomic rename.

## `rebuildFromStream(batches, capacityOverride?)`

```ts
filter.rebuildFromStream(
  batches: AsyncIterable<string[]>,
  capacityOverride?: number,
): Promise<void>
```

Rebuilds from streamed batches. `capacityOverride` is useful when the live row count is known at rebuild time.

Do not run two rebuilds of one filter at once: they share the building key. The one whose building key is taken fails, but the other can publish a filter that misses items. Serialize them in the caller.

## Ready markers and failed adds

A rebuild misses an item when the item's `addOrThrow()` fails after the rebuild has read the source. Marking the filter ready would then report a stored item as absent. These functions prevent that once the failed add has been invalidated. `publishBloomReadyAfterRebuild()` stores a random token before it calls `rebuild`, `invalidateBloomReadyAfterFailedAdd()` unlinks the token, and the markers are published only if the token is unchanged. A direct call to `rebuild()` or `rebuildFromStream()` stores no token, so it is not guarded.

```ts
import {
  bloomRebuildTokenKey,
  invalidateBloomReadyAfterFailedAdd,
  publishBloomReadyAfterRebuild,
} from "valkyries/bloom-filter";

const readyKey = "bloom-filter:users:ready";
const tokenKey = bloomRebuildTokenKey(readyKey);

await publishBloomReadyAfterRebuild({
  tokenKey,
  readyKeys: [readyKey],
  rebuild: () => filter.rebuildFromStream(readAllUserIds()),
  requestRebuild: () => enqueueRebuild("users"),
});

try {
  await filter.addOrThrow([userId]);
} catch (error) {
  reportError(error);
  const result = await invalidateBloomReadyAfterFailedAdd({
    readyKeys: [readyKey],
    tokenKey,
    requestRebuild: () => enqueueRebuild("users"),
  });
  if (result.status !== "done") scheduleInvalidationRetry(readyKey, result.status);
}
```

- `requestRebuild` must cause a rebuild that starts after the call, even when one is already running. A queue that drops the request because a rebuild is active would leave the filter unready.
- Each function takes an optional `client`, which defaults to the package cache client. Pass the client the filter uses.
- `publishBloomReadyAfterRebuild()` accepts `value` (default `"1"`), `ttlSeconds` for the markers (default: no expiry) and `tokenTtlSeconds` (default: 7 days, which must exceed the longest rebuild). It throws when Valkey or `rebuild` fails.
- `invalidateBloomReadyAfterFailedAdd()` unlinks every key in `readyKeys`: pass each marker that covers the items that were not added. It requests a rebuild only if a marker or the token existed, or if the unlink failed. It never throws: errors go to the handler set with `setValkeyErrorHandler()`, and the resolved `status` names the step that failed, with its `error`.
  - `"done"`: nothing is left to do.
  - `"unlink-failed"`: the markers may still be set, so `existsIfReady()` can report a stored item as absent, and a running rebuild can still publish its markers. To retry, `UNLINK` the ready keys and the token, then request a rebuild even if the retry removes 0 keys, because the failed attempt may have removed them. A rebuild was also requested once, without waiting for it.
  - `"rebuild-request-failed"`: the filter is unready, and stays so until a requested rebuild completes and publishes its markers. Retry only the request.
  - Only saturation errors are retried inside the call. A longer retry, and its timing, belongs to the caller.
- `publishBloomReadyMarkersIfUnchanged({ guardKey, expected, readyKeys, value?, ttlSeconds?, unlinkGuard?, client? })` is the atomic step on its own, for callers that guard with their own value, such as a generation counter. Pass `"0"` as `expected` for an absent guard. It resolves to whether the markers were published.
- With Valkey Cluster, the guard and all ready keys must share a hash slot.

## `delete()`

```ts
filter.delete(): Promise<void>
```

Deletes the live and building keys.

## `deleteWithAdditionalKeys(additionalKeys)`

```ts
filter.deleteWithAdditionalKeys(additionalKeys: string[]): Promise<void>
```

Deletes the live key, building key, and additional caller-owned keys such as readiness markers.

## `keyExists()`

```ts
filter.keyExists(): Promise<boolean>
```

Returns whether the live filter key exists.

## `isReady(readyKey)`

```ts
filter.isReady(readyKey: string): Promise<boolean>
```

Returns `true` only when both the live filter key and `readyKey` exist.

## `getKey()`

```ts
filter.getKey(): string
```

Returns the live filter key.

## `getBuildingKey()`

```ts
filter.getBuildingKey(): string
```

Returns the staging key used by rebuilds.

## `getConfig()`

```ts
filter.getConfig(): {
  name: string;
  capacity: number;
  errorRate: number;
  batchSize: number;
  liveKey: string;
  buildingKey: string;
}
```

Returns runtime configuration values.

## Helper Exports

```ts
import {
  LUA_UNPACK_BATCH_SIZE,
  isBloomMissingKeyError,
  normalizeBloomCheckResult,
} from "valkyries";
```

- `LUA_UNPACK_BATCH_SIZE`: maximum Lua unpack batch size used internally.
- `isBloomMissingKeyError(error)`: detects missing Bloom filter errors.
- `normalizeBloomCheckResult(result)`: normalizes Valkey Bloom return values to booleans.

## Events

The Bloom filter emits:

- `bloom-filter:exists` with `{ name, item, result }`.
- `bloom-filter:mexists` with `{ name, items, results }`.
- `bloom-filter:add` with `{ name, items }`.
