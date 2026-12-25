# valkyries

Valkey utilities for Node.js services: cache helpers, Bloom filters, dynamic configuration, and sliding-window rate limiting.

## Install

```sh
pnpm add valkyries @valkey/valkey-glide
```

`valkyries` is ESM-only and requires Node.js 24 or newer. It also runs on Bun, including in `bun build --compile` executables, which embed its Lua scripts. The package has no top-level await: clients are created synchronously and connect on first use.

## Valkey

By default the package reads `VALKEY_URL`, falling back to `redis://localhost:6379`.

Specialized URLs can split traffic by data type:

```sh
VALKEY_CACHE_URL=redis://localhost:6379
VALKEY_RATE_LIMITER_URL=redis://localhost:6379
VALKEY_DYNAMIC_CONFIG_URL=redis://localhost:6379
```

Connection tuning (applies to all package-managed clients):

```sh
VALKEY_INFLIGHT_REQUESTS_LIMIT=1000  # max concurrent in-flight requests per client (default: 1000)
VALKEY_REQUEST_TIMEOUT_MS=500        # per-request timeout in milliseconds (default: 500)
```

Bloom filters require Valkey with the Bloom module. For local development and CI, use Valkey Bundle:

```sh
docker run --rm -p 6379:6379 valkey/valkey-bundle:latest
```

## Cache

```ts
import { ValkeyCache } from "valkyries";

const cache = new ValkeyCache({ prefix: "users", ttlSeconds: 300 });

const getUser = cache.cacheGetByAny(async (id) => {
  return await loadUserFromDatabase(id);
});

const user = await getUser("user_123");
await cache.invalidateCacheGetByAny("user_123");
```

Cache keys are normalized with `trim().toLowerCase()`. Use `keySerializer` for composite keys.

Stale hits are refreshed in the background without blocking the read. Pass `runBackgroundRefresh` to choose the async context those detached refreshes run in, for example to keep them out of a per-request `AsyncLocalStorage` profiler:

```ts
const cache = new ValkeyCache({
  prefix: "users",
  ttlSeconds: 300,
  runBackgroundRefresh: (refresh) => requestContext.exit(refresh),
});
```

It defaults to `(refresh) => refresh()`. Wrapper errors are reported through `setValkeyErrorHandler()` and never reject the read. See [Cache](docs/cache.md#background-refresh-context).

## Bloom Filters

```ts
import { ValkeyBloomFilter } from "valkyries";

const filter = new ValkeyBloomFilter({
  name: "users",
  capacity: 1_000_000,
  errorRate: 0.01,
});

await filter.ensureExists();
await filter.add(["user_123"]);

const maybeExists = await filter.existsIfReady("users:ready", "user_123");
```

`null` means the filter is missing or not ready and callers should fall back to the authoritative store.

## Dynamic Config

```ts
import { DynamicConfig } from "valkyries";

const flags = new DynamicConfig({
  key: "feature-flags",
  fieldTypes: { enabled: "boolean", sampleRate: "number" },
  defaultFields: { enabled: false, sampleRate: 0 },
});

await flags.waitForInitialization();
await flags.setField("enabled", true);
```

Dynamic config stores fields in a Valkey hash and publishes changes over pub/sub. A default is used only when no value is set, and defaults are never written to Valkey.

## Channel Pub/Sub

`valkyries/channel-pubsub` provides ephemeral, key-scoped pub/sub with caller-owned client
configuration and lifecycle. It is not re-exported from the package root.

```ts
import { createChannelPubSub } from "valkyries/channel-pubsub";

const events = createChannelPubSub<{ status: string }>("exports", {
  clientConfig: { addresses: [{ host: "localhost", port: 6379 }] },
});
```

See [Channel pub/sub](docs/channel-pubsub.md) for lifecycle and error-handling details.

## Rate Limiter

```ts
import { RateLimiter } from "valkyries";

const limiter = new RateLimiter({ prefix: "login", ttlSeconds: 60 });
const { limited, counts } = await limiter.addAndCheck(["ip:127.0.0.1"], 10);
```

`addAndCheck()` increments first and blocks when any post-add count is greater than or equal to the threshold.

## Client Injection

Every class accepts an optional `GlideClient` for tests or custom connection management:

```ts
import { GlideClient } from "@valkey/valkey-glide";
import { ValkeyCache, glideConfigFromUrl } from "valkyries";

const client = await GlideClient.createClient(glideConfigFromUrl("redis://localhost:6379"));
const cache = new ValkeyCache({ prefix: "custom", ttlSeconds: 60, client });
```

Call `closeValkeyClients()` to close package-managed clients. Pass `{ throwOnError: true }` to reject with an `AggregateError` if any close fails.

## Scan and Unlink Keys

Use `scanAndUnlinkKeys()` for cancellable, pattern-based cleanup with explicit scan and deletion
counts:

```ts
import { scanAndUnlinkKeys } from "valkyries";

const result = await scanAndUnlinkKeys(client, "cache:*", {
  matches: (key) => Buffer.from(key).toString("utf8").startsWith("cache:users:"),
  signal: abortController.signal,
});
```

The result reports `scannedKeys`, `matchedKeys`, and keys confirmed removed by `UNLINK` as
`unlinkedKeys`. `SCAN` is non-snapshot, so these counts can include duplicates or omit keys while
the keyspace changes.

Use `scanAndUnlinkKeyPrefixes()` to flush several literal prefixes serially. Prefixes are
glob-escaped, later prefixes still run after a failure, and several failures are combined into an
`AggregateError` that reports `unlinkedKeys`:

```ts
const { unlinkedKeys } = await scanAndUnlinkKeyPrefixes(client, ["cache:users:", "cache:teams:"], {
  signal: abortController.signal,
});
```

## Expire Keys Without a TTL

Use `expireKeysWithNoExpiry()` to apply a TTL only when matching keys still have no expiry:

```ts
import { expireKeysWithNoExpiry } from "valkyries";

const result = await expireKeysWithNoExpiry(client, {
  pattern: "cache:*",
  ttl: 86_400,
  shouldExpire: (key) => Buffer.from(key).toString("utf8").startsWith("cache:users:"),
  signal: abortController.signal,
  batchSize: 250,
});
```

The result reports `scannedKeys`, `matchedKeys`, and `expiredKeys`. The helper uses `EXPIRE NX`,
so it never replaces a TTL that was added concurrently. `SCAN` is non-snapshot, so counts can
include duplicates or omit keys while the keyspace changes. `scanCount` is a SCAN hint, while
`batchSize` independently bounds each EXPIRE pipeline.

## Documentation

- [Configuration](docs/configuration.md)
- [API reference](docs/api.md)
- [Clients](docs/clients.md)
- [Cache](docs/cache.md)
- [Bloom filters](docs/bloom-filters.md)
- [Dynamic config](docs/dynamic-config.md)
- [Channel pub/sub](docs/channel-pubsub.md)
- [Rate limiter](docs/rate-limiter.md)
- [Idempotency keys](docs/idempotency-key.md)
- [Conditional operations](docs/conditional-operations.md)
- [Renewable leases](docs/lease.md)
- [Events and metrics](docs/events-and-metrics.md)
- [Lua scripts](docs/lua-scripts.md)
- [Diagnostics](docs/diagnostics.md)
- [Utilities](docs/utilities.md)
- [Testing and CI](docs/testing-and-ci.md)
- [Migration guide](docs/migration.md)
