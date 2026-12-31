import type { GlideClient, GlideString } from "@valkey/valkey-glide";

export type ScanAndUnlinkKeysOptions = {
  /** Stops before or after each SCAN and UNLINK command boundary. */
  signal?: AbortSignal;
  /** Selects scanned string or Buffer keys to unlink. Defaults to every scanned key. */
  matches?: (key: GlideString) => boolean;
};

/**
 * The client methods `scanAndUnlinkKeys` calls. Any client with GLIDE-compatible `scan` and
 * `unlink` signatures is accepted, including GLIDE forks that do not share the `GlideClient` class.
 */
export type ScanAndUnlinkKeysClient = Pick<GlideClient, "scan" | "unlink">;

export type ScanAndUnlinkKeysResult = {
  /** Number of keys returned by SCAN, including any duplicates from its non-snapshot iteration. */
  scannedKeys: number;
  /** Number of scanned keys accepted by matches. */
  matchedKeys: number;
  /** Number of keys confirmed by UNLINK as removed. */
  unlinkedKeys: number;
};

export type ExpireKeysWithNoExpiryOptions = {
  /** Valkey SCAN pattern for keys to evaluate. */
  pattern: string;
  /** TTL in seconds to apply only where the key has no expiry. */
  ttl: number;
  /** Selects scanned string or Buffer keys to expire. Defaults to every scanned key. */
  shouldExpire?: (key: GlideString) => boolean;
  /** Stops before or after each SCAN and EXPIRE-batch command boundary. */
  signal?: AbortSignal;
  /** SCAN COUNT hint. Defaults to 500. */
  scanCount?: number;
  /** Maximum number of EXPIRE commands in one non-atomic pipeline. Defaults to 500. */
  batchSize?: number;
};

export type ExpireKeysWithNoExpiryResult = {
  /** Number of keys returned by SCAN, including any duplicates from its non-snapshot iteration. */
  scannedKeys: number;
  /** Number of scanned keys accepted by shouldExpire. */
  matchedKeys: number;
  /** Number of keys confirmed by EXPIRE NX as newly given a TTL. */
  expiredKeys: number;
};

export type ValkeyClientsOption = {
  cacheClient?: GlideClient;
  rateLimiterClient?: GlideClient;
  dynamicConfigClient?: GlideClient;
};

export type RateLimiterOptions = {
  /** The prefix to use for the rate limiter */
  prefix: string;
  /** The TTL in seconds for the rate limiter */
  ttlSeconds: number;
  /** Optional Valkey client. Defaults to the package rate limiter client. */
  client?: GlideClient;
  /**
   * Maximum number of retry attempts on inflight-saturation errors
   * (default: VALKEY_INFLIGHT_RETRY_ATTEMPTS env or 3).
   */
  inflightRetryAttempts?: number;
  /**
   * Minimum delay in milliseconds between saturation-retry attempts
   * (default: VALKEY_INFLIGHT_RETRY_DELAY_MS env or 1000).
   * Actual delay is jittered in [delayMs, delayMs * 5].
   */
  inflightRetryDelayMs?: number;
};

export type RateLimiterConsumeOptions = {
  /** A key is refused when its current count + cost >= threshold */
  threshold: number;
  /** Positive integer units to charge every id (default 1, max 10_000) */
  cost?: number;
  /** Overrides the instance TTL for this call */
  ttlSeconds?: number;
};

export type RateLimiterConsumeResult = {
  /** True when any id is over budget; nothing was charged */
  limited: boolean;
  /** Pre-call counts when limited, post-charge counts otherwise. Aligns with filtered ids. */
  counts: number[];
  /** Longest wait until every limited id could absorb the cost; 0 when not limited */
  retryAfterMs: number;
};

export type RateLimiterWindow = {
  /** The prefix to use for this window's rate-limiter key */
  prefix: string;
  /** The logical ID being limited. When hashTag is set, this is appended after the hash tag. */
  id: string;
  /** The TTL in seconds for this window */
  ttlSeconds: number;
  /** The post-add count threshold where this window becomes limited */
  threshold: number;
  /** Optional Redis Cluster hash tag. All windows in one call must share the same hash tag. */
  hashTag?: string;
  /** When true, already-limited windows are counted without writing another member. */
  skipWriteWhenLimited?: boolean;
};

/** A window of `RateLimiter.consumeWindows`, which never writes to a limited window. */
export type RateLimiterConsumeWindow = Omit<RateLimiterWindow, "skipWriteWhenLimited">;
export type RateLimiterConsumeWindowsOptions = Omit<RateLimiterAddAndCheckWindowsOptions, "mode">;
export type RateLimiterConsumeOnceOptions = {
  /** The charge is refused when the current count + 1 >= threshold */
  threshold: number;
  /** Overrides the instance TTL. Use the same value for every call on an ID. */
  ttlSeconds?: number;
  /**
   * Record a refused charge, so that a retry is refused too and the refusal counts toward the
   * window. Defaults to false: a refusal records nothing, and a retry is checked again.
   */
  recordRefusals?: boolean;
};
export type RateLimiterConsumeOnceResult = {
  /** True when the charge is refused */
  limited: boolean;
  /** Entries in the window after the call */
  count: number;
  /** Wait until this charge could be admitted; 0 when not limited */
  retryAfterMs: number;
  /** True when an earlier call already decided this charge */
  replayed: boolean;
};
export type RateLimiterAddAndCheckWindowsOptions = {
  /** Optional Valkey client. Defaults to the package rate limiter client. */
  client?: GlideClient;
  /**
   * Stop processing later windows as soon as an earlier window is limited.
   * Defaults to record-all.
   */
  mode?: "record-all" | "stop-on-limited";
  /**
   * Maximum number of retry attempts on inflight-saturation errors
   * (default: VALKEY_INFLIGHT_RETRY_ATTEMPTS env or 3).
   */
  inflightRetryAttempts?: number;
  /**
   * Minimum delay in milliseconds between saturation-retry attempts
   * (default: VALKEY_INFLIGHT_RETRY_DELAY_MS env or 1000).
   * Actual delay is jittered in [delayMs, delayMs * 5].
   */
  inflightRetryDelayMs?: number;
};

export type ValkeyCacheOptions<K = string> = {
  /** The prefix to use for the cache */
  prefix: string;
  /** The TTL in seconds for non-null values */
  ttlSeconds: number;
  /** The TTL in seconds for null values, defaults to ttlSeconds / 60 */
  nullTtlSeconds?: number;
  /**
   * The mode to use: 'json' (default) for JSON serialization, 'text' for raw
   * text storage, 'buffer' for Buffer storage
   */
  mode?: "json" | "text" | "buffer";
  /**
   * Fraction of ttlSeconds representing the age threshold; values are stale when
   * ttlSecondsRemaining < (1 - staleTtlAge) * ttlSeconds (0-1, defaults to 0.9)
   */
  staleTtlAge?: number;
  /** When false, stale cache hits are returned without a background refresh. Defaults to true. */
  staleRefresh?: boolean;
  /**
   * Wraps every detached background refresh (stale refresh-ahead in cacheGetByAny and
   * cacheGetByAnyBatch). Called once per refresh with a function that runs it; call it and
   * return its promise, e.g. to run the refresh in a different AsyncLocalStorage context.
   * valkyries never changes async context itself. The refresh reports its own errors via
   * handleValkeyError and its promise always resolves; errors thrown by the wrapper are also
   * reported and never reject the caller's read. Defaults to `(refresh) => refresh()`.
   */
  runBackgroundRefresh?: (refresh: () => Promise<void>) => Promise<void>;
  /**
   * Optional bloom filter for negative lookups — skip DB calls for entities
   * that definitely don't exist
   */
  bloomFilter?: import("./bloom-filter.mts").ValkeyBloomFilter;
  /**
   * Optional runtime feature flag — if provided, called per-request;
   * bloom filter is bypassed when it returns false
   */
  bloomFilterEnabled?: () => boolean;
  /** Optional Valkey client. Defaults to the package cache client. */
  client?: GlideClient;
  /**
   * When true (default), a Valkey read error in cacheGetByAny / cacheGetByAnyBatch is reported
   * via handleValkeyError and the fetch function is called directly as a fallback instead of
   * propagating the error to the caller. Set to false for caches that must not silently bypass
   * Valkey (e.g. strongly-consistent auth caches).
   */
  fallbackOnReadError?: boolean;
  /**
   * Maximum number of retry attempts on inflight-saturation errors
   * (default: VALKEY_INFLIGHT_RETRY_ATTEMPTS env or 3).
   */
  inflightRetryAttempts?: number;
  /**
   * Minimum delay in milliseconds between saturation-retry attempts
   * (default: VALKEY_INFLIGHT_RETRY_DELAY_MS env or 1000).
   * Actual delay is jittered in [delayMs, delayMs * 5].
   */
  inflightRetryDelayMs?: number;
} & (K extends string
  ? {
      /**
       * Converts a key to its string representation for cache storage.
       * The returned string is automatically lowercased and trimmed before use.
       * Defaults to `String(key)` for string keys.
       */
      keySerializer?: (key: K) => string;
    }
  : {
      /**
       * Converts a key to its string representation for cache storage.
       * The returned string is automatically lowercased and trimmed before use.
       */
      keySerializer: (key: K) => string;
    });

export type ValkeyCacheMode = "json" | "text" | "buffer";
export type ValkeyCacheResponse = Promise<string | Buffer | Record<string, unknown> | null>;

export type DynamicConfigField = string | number | boolean;
export type DynamicConfigFieldType = "string" | "number" | "boolean";
export type DynamicConfigOptions = {
  /** The TTL in seconds until the values become stale and values are re-fetched */
  staleTtlSeconds?: number | null;
  /** The key of the hash to use for the distributed configuration */
  key: string;
  /** The fields and types of the hash to use for the distributed configuration */
  fieldTypes: Record<string, DynamicConfigFieldType>;
  /** The value of each field that has no value set. Defaults are never written to Valkey. */
  defaultFields: Record<string, DynamicConfigField>;
  /**
   * Loads saved values for fields that Valkey does not have, for example after a flush. Return only
   * the fields that have a saved value; the others get their default and are not asked for again
   * until the hash is cleared or the field type changes.
   * Throw instead of returning a partial result: then no value is written, initialization rejects,
   * and a refresh keeps the local values and runs again later.
   */
  loadMissingFields?: (
    names: readonly string[],
  ) => Promise<Readonly<Record<string, DynamicConfigField | null>>>;
  /** Optional Valkey client. Defaults to the package dynamic config client. */
  client?: GlideClient;
  /**
   * Maximum number of retry attempts on inflight-saturation errors
   * (default: VALKEY_INFLIGHT_RETRY_ATTEMPTS env or 3).
   */
  inflightRetryAttempts?: number;
  /**
   * Minimum delay in milliseconds between saturation-retry attempts
   * (default: VALKEY_INFLIGHT_RETRY_DELAY_MS env or 1000).
   * Actual delay is jittered in [delayMs, delayMs * 5].
   */
  inflightRetryDelayMs?: number;
};

export type ValkeyBloomFilterOptions = {
  /** The name of the bloom filter (used for key prefixing) */
  name: string;
  /** The expected capacity (number of items) */
  capacity: number;
  /** The target error rate (0-1, e.g., 0.01 for 1%) */
  errorRate: number;
  /** The batch size for bulk operations (optional, defaults to 10,000; Lua paths clamp to 5,000) */
  batchSize?: number;
  /** Maximum number of Bloom write chunks in flight at once. Defaults to 16. */
  concurrencyLimit?: number;
  /** The expansion rate for auto-growth (optional, defaults to 2) */
  expansionRate?: number;
  /**
   * TTL in seconds of the building key, so a rebuild that dies does not leave it behind. A rebuild
   * that runs longer fails. The live key never inherits it. Defaults to 86,400 (1 day).
   */
  buildingKeyTtlSeconds?: number;
  /** Optional Valkey client. Defaults to the package cache client. */
  client?: GlideClient;
  /**
   * Maximum number of retry attempts on inflight-saturation errors
   * (default: VALKEY_INFLIGHT_RETRY_ATTEMPTS env or 3).
   */
  inflightRetryAttempts?: number;
  /**
   * Minimum delay in milliseconds between saturation-retry attempts
   * (default: VALKEY_INFLIGHT_RETRY_DELAY_MS env or 1000).
   * Actual delay is jittered in [delayMs, delayMs * 5].
   */
  inflightRetryDelayMs?: number;
};
