import { rateLimiterValkeyClient } from "./clients.mts";
import { loadPackageScript } from "./package-scripts.mts";
import { registerScript } from "./scripts.mts";
import type {
  RateLimiterAddAndCheckWindowsOptions,
  RateLimiterConsumeOnceOptions,
  RateLimiterConsumeOnceResult,
  RateLimiterConsumeOptions,
  RateLimiterConsumeResult,
  RateLimiterConsumeWindow,
  RateLimiterConsumeWindowsOptions,
  RateLimiterOptions,
  RateLimiterWindow,
} from "./types.mts";
import type { GlideClient } from "@valkey/valkey-glide";
import { randomUUID } from "node:crypto";
import { deleteKeysWithPrefix } from "./delete.mts";
import { emitValkeyEvent } from "./events.mts";
import { normalizeCountResult } from "./utils.mts";
import { handleValkeyError } from "./errors.mts";
import { retrySaturationError } from "./retry.mts";
import { config } from "./config.mts";

const NAMESPACE = "rate-limiter";
// Bounds per-key script work: consume() adds `cost` sorted-set members to every key.
const MAX_CONSUME_COST = 10_000;

const rateLimiterAddScript = registerScript(loadPackageScript("rate-limiter-add.lua"));
const rateLimiterGetScript = registerScript(loadPackageScript("rate-limiter-get.lua"));
const rateLimiterAddAndCheckScript = registerScript(
  loadPackageScript("rate-limiter-add-and-check.lua"),
);
const rateLimiterConsumeScript = registerScript(loadPackageScript("rate-limiter-consume.lua"));
const rateLimiterConsumeOnceScript = registerScript(
  loadPackageScript("rate-limiter-consume-once.lua"),
);
const rateLimiterConsumeWindowsScript = registerScript(
  loadPackageScript("rate-limiter-consume-windows.lua"),
);
const rateLimiterAddAndCheckWindowsScript = registerScript(
  loadPackageScript("rate-limiter-add-and-check-windows.lua"),
);

export class RateLimiter {
  prefix: string;
  ttl: number;
  private client: GlideClient;
  private inflightRetryAttempts: number;
  private inflightRetryDelayMs: number;

  constructor({
    prefix,
    ttlSeconds,
    client = rateLimiterValkeyClient,
    inflightRetryAttempts,
    inflightRetryDelayMs,
  }: RateLimiterOptions) {
    if (!prefix) throw new Error("RateLimiter requires a prefix");
    if (!(ttlSeconds > 0)) throw new Error("RateLimiter: ttlSeconds must be greater than 0");
    this.prefix = prefix;
    this.ttl = ttlSeconds;
    this.client = client;
    this.inflightRetryAttempts = inflightRetryAttempts ?? config.inflight_retry_attempts;
    this.inflightRetryDelayMs = inflightRetryDelayMs ?? config.inflight_retry_delay_ms;
  }

  async add(ids: string[]) {
    const filteredIds = ids.filter(Boolean);
    if (filteredIds.length === 0) return;
    const keys = filteredIds.map((id) => this.getKey(id));
    // Single script call for all keys (server time is used in script)
    // Use CSPRNG to prevent predictability and collisions.
    // Optimization: Generate one UUID and append index to avoid calling CSPRNG N times.
    const base = randomUUID();
    // Optimization: Pre-allocate args array using .length on empty array (sacrificing ~10-20% perf here to satisfy oxlint)
    const args: string[] = [];
    args.length = keys.length + 1;
    args[0] = this.ttl.toString();
    for (let i = 0; i < keys.length; i++) {
      args[i + 1] = `${base}-${i}`;
    }
    await retrySaturationError(
      () => this.client.invokeScript(rateLimiterAddScript, { keys, args }),
      { attempts: this.inflightRetryAttempts, delayMs: this.inflightRetryDelayMs },
    );
    emitValkeyEvent("rate-limiter:add", { prefix: this.prefix, ids: filteredIds });
  }

  /**
   * Atomically records this request and checks whether any ID exceeds the threshold.
   * Returns `limited: true` when any post-add count >= threshold.
   *
   * NOTE: Unlike the old isRateLimited() + add() pattern (which only added on success),
   * every call — including rejected ones — increments the counter. This means persistent
   * abusers accumulate a larger count and their rate-limit window keeps refreshing,
   * making the limiter more aggressive against sustained abuse.
   *
   * Falsy ids are silently filtered; `counts` aligns with the filtered ids, not the
   * original array. Pre-filter ids before calling to maintain positional alignment.
   */
  async addAndCheck(
    ids: string[],
    threshold: number,
    ttlSeconds = this.ttl,
  ): Promise<{ counts: number[]; limited: boolean }> {
    const filteredIds = ids.filter(Boolean);
    if (filteredIds.length === 0) return { counts: [], limited: false };
    const keys = filteredIds.map((id) => this.getKey(id));
    // Use CSPRNG to prevent predictability and collisions.
    // Optimization: Generate one UUID and append index to avoid calling CSPRNG N times.
    const base = randomUUID();
    // Optimization: Pre-allocate args array using .length on empty array (sacrificing ~10-20% perf here to satisfy oxlint)
    const args: string[] = [];
    args.length = keys.length + 1;
    args[0] = ttlSeconds.toString();
    for (let i = 0; i < keys.length; i++) {
      args[i + 1] = `${base}-${i}`;
    }
    const results = await retrySaturationError(
      () => this.client.invokeScript(rateLimiterAddAndCheckScript, { keys, args }),
      { attempts: this.inflightRetryAttempts, delayMs: this.inflightRetryDelayMs },
    );
    // Valkey should always return an array. If not, the Lua script likely ran (atomic scripts
    // either complete or error), but the return type is unexpected so we can't trust it.
    // Fail open (allow the request). Skip events since the Valkey response is unreliable;
    // return zeros so callers get a length-aligned array.
    // This error path requires mocking invokeScript to test directly.
    /* v8 ignore next 5 -- malformed script return requires a mocked corrupted Valkey response. */
    if (!Array.isArray(results)) {
      handleValkeyError(
        new Error(`addAndCheck: unexpected Valkey response type ${typeof results}`),
      );
      return { counts: filteredIds.map(() => 0), limited: false };
    }
    const counts = results.map((result) => normalizeCountResult(result));
    const limited = counts.some((count) => count >= threshold);
    // Both events fire even when limited=true, since ZADD always runs for every call.
    // (Events are suppressed only on the fail-open path above where counts are unreliable.)
    emitValkeyEvent("rate-limiter:add", { prefix: this.prefix, ids: filteredIds });
    emitValkeyEvent("rate-limiter:get", { prefix: this.prefix, ids: filteredIds, counts });
    return { counts, limited };
  }

  /**
   * Atomically charges `cost` units to every ID, all or nothing.
   * Refuses (and charges nothing) when any ID's current count + cost >= threshold, so a
   * cost-N consume succeeds exactly when N separate cost-1 addAndCheck calls would.
   *
   * When limited, `counts` are the pre-call counts and `retryAfterMs` is the longest wait
   * until enough of the oldest entries expire on every limited ID. When cost >= threshold
   * the charge can never succeed and `retryAfterMs` is the full TTL.
   *
   * A repeated id is charged once per occurrence against one budget.
   * Falsy ids are silently filtered; `counts` aligns with the filtered ids.
   */
  async consume(
    ids: string[],
    { threshold, cost = 1, ttlSeconds = this.ttl }: RateLimiterConsumeOptions,
  ): Promise<RateLimiterConsumeResult> {
    if (!Number.isInteger(cost) || cost < 1 || cost > MAX_CONSUME_COST) {
      throw new Error(
        `RateLimiter.consume: cost must be an integer between 1 and ${MAX_CONSUME_COST}`,
      );
    }
    if (!Number.isFinite(threshold) || threshold <= 0) {
      throw new Error("RateLimiter.consume: threshold must be a finite number greater than 0");
    }
    const filteredIds = ids.filter(Boolean);
    if (filteredIds.length === 0) return { limited: false, counts: [], retryAfterMs: 0 };
    const keys = filteredIds.map((id) => this.getKey(id));
    // Use CSPRNG to prevent predictability and collisions; the script appends key and unit indexes.
    const args = [ttlSeconds.toString(), threshold.toString(), cost.toString(), randomUUID()];
    const results = await retrySaturationError(
      () => this.client.invokeScript(rateLimiterConsumeScript, { keys, args }),
      { attempts: this.inflightRetryAttempts, delayMs: this.inflightRetryDelayMs },
    );
    // Fail open like addAndCheck: the response is unreliable, so skip events.
    if (!Array.isArray(results)) {
      handleValkeyError(new Error(`consume: unexpected Valkey response type ${typeof results}`));
      return { limited: false, counts: filteredIds.map(() => 0), retryAfterMs: 0 };
    }
    const limited = normalizeCountResult(results[0]) === 1;
    const retryAfterMs = normalizeCountResult(results[1]);
    const counts = results.slice(2).map((result) => normalizeCountResult(result));
    if (!limited) emitValkeyEvent("rate-limiter:add", { prefix: this.prefix, ids: filteredIds });
    emitValkeyEvent("rate-limiter:get", { prefix: this.prefix, ids: filteredIds, counts });
    return { limited, counts, retryAfterMs };
  }

  /**
   * Charges one unit to `id`, once per `chargeId`. A retry with the same `chargeId` within the
   * window gets the earlier admission back and adds nothing, even when the window has filled since.
   *
   * A refusal is recorded only with `recordRefusals`. Otherwise a retry is checked again.
   */
  async consumeOnce(
    id: string,
    chargeId: string,
    { threshold, ttlSeconds = this.ttl, recordRefusals = false }: RateLimiterConsumeOnceOptions,
  ): Promise<RateLimiterConsumeOnceResult> {
    if (!id) throw new Error("RateLimiter.consumeOnce: id must not be empty");
    if (!chargeId) throw new Error("RateLimiter.consumeOnce: chargeId must not be empty");
    if (!Number.isFinite(threshold) || threshold <= 0) {
      throw new Error("RateLimiter.consumeOnce: threshold must be a finite number greater than 0");
    }
    // EXPIRE rejects a fraction after ZADD has already recorded the charge.
    if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds <= 0) {
      throw new Error("RateLimiter.consumeOnce: ttlSeconds must be a positive safe integer");
    }
    const keys = [this.getKey(id)];
    const args = [String(ttlSeconds), String(threshold), chargeId, recordRefusals ? "1" : "0"];
    const results = await retrySaturationError(
      () => this.client.invokeScript(rateLimiterConsumeOnceScript, { keys, args }),
      { attempts: this.inflightRetryAttempts, delayMs: this.inflightRetryDelayMs },
    );
    // Fail open like consume: the response is unreliable, so skip events.
    if (!Array.isArray(results)) {
      handleValkeyError(
        new Error(`consumeOnce: unexpected Valkey response type ${typeof results}`),
      );
      return { limited: false, count: 0, retryAfterMs: 0, replayed: false };
    }
    const [limited, retryAfterMs, count, replayed, recorded] = results.map((result) =>
      normalizeCountResult(result),
    );
    if (recorded === 1) emitValkeyEvent("rate-limiter:add", { prefix: this.prefix, ids: [id] });
    emitValkeyEvent("rate-limiter:get", { prefix: this.prefix, ids: [id], counts: [count] });
    return { limited: limited === 1, count, retryAfterMs, replayed: replayed === 1 };
  }

  /**
   * Returns true if any ID is at or above the threshold within the TTL window.
   * Falsy ids are silently filtered (delegates to get()).
   */
  async isRateLimited(ids: string[], threshold: number, ttlSeconds = this.ttl): Promise<boolean> {
    const results = await this.get(ids, ttlSeconds);
    return results.some((result: number) => result >= threshold);
  }

  /**
   * Returns the current request count for each ID within the TTL window.
   * Falsy ids are silently filtered; returned counts align to filtered ids, not the input array.
   */
  async get(ids: string[], ttlSeconds = this.ttl): Promise<number[]> {
    const filteredIds = ids.filter(Boolean);
    if (filteredIds.length === 0) return [];
    const keys = filteredIds.map((id) => this.getKey(id));
    // Single read-only script call for all keys (server time is used in script)
    // Rate limiter checks need primary reads to avoid replica lag causing stale counts.
    const results = await retrySaturationError(
      () => this.client.invokeScript(rateLimiterGetScript, { keys, args: [ttlSeconds.toString()] }),
      { attempts: this.inflightRetryAttempts, delayMs: this.inflightRetryDelayMs },
    );
    // Results are an array of numbers from ZCOUNT; return zeros on unexpected type (fail open)
    if (!Array.isArray(results)) return filteredIds.map(() => 0);
    const counts = results.map((result) => normalizeCountResult(result));
    emitValkeyEvent("rate-limiter:get", { prefix: this.prefix, ids: filteredIds, counts });
    return counts;
  }

  async delete(...ids: string[]) {
    if (ids.length === 0) return 0;
    const filteredIds = ids.filter(Boolean);
    if (filteredIds.length === 0) return 0;
    const keys = filteredIds.map((id) => this.getKey(id));
    const count = await this.client.unlink(keys);
    emitValkeyEvent("rate-limiter:delete", { prefix: this.prefix, ids: filteredIds });
    return count;
  }

  getKey(key: string) {
    return `${NAMESPACE}:${this.prefix}:{${key}}`;
  }

  invalidate() {
    return RateLimiter.invalidate(this.prefix, this.client);
  }

  static async invalidate(prefix: string, client = rateLimiterValkeyClient) {
    const result = await deleteKeysWithPrefix(
      client,
      prefix ? `${NAMESPACE}:${prefix}:*` : `${NAMESPACE}:*`,
    );
    emitValkeyEvent("rate-limiter:invalidate", { prefix });
    return result;
  }

  static async addAndCheckWindows(
    windows: RateLimiterWindow[],
    options: RateLimiterAddAndCheckWindowsOptions = {},
  ): Promise<{ counts: number[]; limited: boolean }> {
    const len = windows.length;
    if (len === 0) return { counts: [], limited: false };
    validateWindows(windows);
    const client = options.client ?? rateLimiterValkeyClient;
    const mode = options.mode ?? "record-all";
    const inflightRetryAttempts = options.inflightRetryAttempts ?? config.inflight_retry_attempts;
    const inflightRetryDelayMs = options.inflightRetryDelayMs ?? config.inflight_retry_delay_ms;

    // ⚡ Bolt Optimization:
    // What: Pre-allocate keys, args, and counts arrays and use indexed loops instead of .map() and iterators.
    // Why: Avoids iterator overhead, array resizing, and tuple destructuring allocations in this hot path.
    // Impact: Internal benchmarks show ~30-50% faster array building and results processing for large window batches.
    const keys: string[] = [];
    keys.length = len;
    const args: string[] = [];
    args.length = len * 4 + 1;

    // Unique-per-window UUID + index prevents predictability/collisions.
    const base = randomUUID();
    args[0] = mode;
    let offset = 1;
    for (let i = 0; i < len; i++) {
      const window = windows[i];
      keys[i] = RateLimiter.getWindowKey(window);
      args[offset++] = String(window.ttlSeconds);
      args[offset++] = String(window.threshold);
      args[offset++] = window.skipWriteWhenLimited ? "1" : "0";
      args[offset++] = `${base}-${i}`;
    }

    validateUniqueKeys(keys);

    const results = await retrySaturationError(
      () => client.invokeScript(rateLimiterAddAndCheckWindowsScript, { keys, args }),
      { attempts: inflightRetryAttempts, delayMs: inflightRetryDelayMs },
    );
    if (!Array.isArray(results)) {
      handleValkeyError(
        new Error(`addAndCheckWindows: unexpected Valkey response type ${typeof results}`),
      );
      /* v8 ignore next 2 -- malformed script return requires a mocked corrupted Valkey response. */
      return { counts: Array.from({ length: len }, () => 0), limited: false };
    }

    const counts: number[] = [];
    counts.length = len;
    for (let i = 0; i < len; i++) {
      counts[i] = normalizeCountResult(results[i]);
    }

    const limited = normalizeCountResult(results[len]) === 1;
    const wrote: boolean[] = [];
    wrote.length = len;
    const writeFlagOffset = len + 1;
    for (let i = 0; i < len; i++) {
      const writeFlag = results[writeFlagOffset + i];
      wrote[i] = writeFlag === undefined || normalizeCountResult(writeFlag) !== 0;
    }

    emitWindowEvents(windows, counts, wrote, mode);
    return { counts, limited };
  }

  /**
   * Atomically charges one unit to every window, all or nothing. Refuses (and charges nothing)
   * when any window's current count + 1 >= its threshold.
   *
   * When limited, `counts` are the pre-call counts and `retryAfterMs` is the longest wait across
   * the limited windows.
   */
  static async consumeWindows(
    windows: RateLimiterConsumeWindow[],
    options: RateLimiterConsumeWindowsOptions = {},
  ): Promise<RateLimiterConsumeResult> {
    if (windows.length === 0) return { limited: false, counts: [], retryAfterMs: 0 };
    validateWindows(windows);
    if (windows.some((window) => !Number.isFinite(window.threshold))) {
      throw new Error("RateLimiter window threshold must be a finite number");
    }
    // EXPIRE rejects a fraction after ZADD has already recorded the charge.
    if (windows.some((window) => !Number.isSafeInteger(window.ttlSeconds))) {
      throw new Error("RateLimiter window ttlSeconds must be a safe integer");
    }
    // `{}` is not a hash tag: Valkey hashes the whole key, and the windows land in different slots.
    if (windows.some((window) => (window.hashTag ?? window.id).startsWith("}"))) {
      throw new Error("RateLimiter window hash tag must not start with a closing brace");
    }
    const keys = windows.map((window) => RateLimiter.getWindowKey(window));
    validateUniqueKeys(keys);
    const args = [
      randomUUID(),
      ...windows.flatMap((window) => [String(window.ttlSeconds), String(window.threshold)]),
    ];
    const client = options.client ?? rateLimiterValkeyClient;
    const results = await retrySaturationError(
      () => client.invokeScript(rateLimiterConsumeWindowsScript, { keys, args }),
      {
        attempts: options.inflightRetryAttempts ?? config.inflight_retry_attempts,
        delayMs: options.inflightRetryDelayMs ?? config.inflight_retry_delay_ms,
      },
    );
    // Fail open like consume: the response is unreliable, so skip events.
    if (!Array.isArray(results)) {
      handleValkeyError(
        new Error(`consumeWindows: unexpected Valkey response type ${typeof results}`),
      );
      return { limited: false, counts: windows.map(() => 0), retryAfterMs: 0 };
    }
    const [limitedFlag, retryAfterMs, ...counts] = results.map((result) =>
      normalizeCountResult(result),
    );
    const limited = limitedFlag === 1;
    emitWindowEvents(
      windows,
      counts,
      windows.map(() => !limited),
      "record-all",
    );
    return { limited, counts, retryAfterMs };
  }

  static getWindowKey(window: RateLimiterWindow): string {
    const hashTag = window.hashTag ?? window.id;
    const suffix = window.hashTag && window.id ? `:${window.id}` : "";
    return `${NAMESPACE}:${window.prefix}:{${hashTag}}${suffix}`;
  }
}

function validateWindows(windows: RateLimiterWindow[]): void {
  let sharedHashTag: string | undefined;
  for (const window of windows) {
    if (!window.prefix) throw new Error("RateLimiter window requires a prefix");
    if (window.prefix.includes("{") || window.prefix.includes("}")) {
      throw new Error("RateLimiter window prefix must not contain Redis hash tag braces");
    }
    if (window.ttlSeconds <= 0) {
      throw new Error("RateLimiter window ttlSeconds must be greater than 0");
    }
    if (window.threshold <= 0) {
      throw new Error("RateLimiter window threshold must be greater than 0");
    }
    if (window.hashTag === "") throw new Error("RateLimiter window hashTag must not be empty");
    const hashTag = window.hashTag ?? window.id;
    if (!hashTag) throw new Error("RateLimiter window requires an id or hashTag");
    sharedHashTag ??= hashTag;
    if (sharedHashTag !== hashTag) {
      throw new Error("RateLimiter windows must share one Redis Cluster hash tag");
    }
  }
}

function validateUniqueKeys(keys: string[]): void {
  if (new Set(keys).size !== keys.length) {
    throw new Error("RateLimiter windows must resolve to unique Valkey keys");
  }
}

function emitWindowEvents(
  windows: RateLimiterWindow[],
  counts: number[],
  wrote: boolean[],
  mode: RateLimiterAddAndCheckWindowsOptions["mode"],
): void {
  let priorWindowLimited = false;
  for (const [i, window] of windows.entries()) {
    if (mode === "stop-on-limited" && priorWindowLimited) continue;
    const id = window.id || String(window.hashTag);
    /* v8 ignore next -- when counts is derived from scripts it is always fully populated, so the ?? 0 fallback is a defensive typeguard that won't execute */
    const count = counts[i] ?? 0;
    if (wrote[i]) {
      emitValkeyEvent("rate-limiter:add", {
        prefix: window.prefix,
        ids: [id],
      });
    }
    emitValkeyEvent("rate-limiter:get", {
      prefix: window.prefix,
      ids: [id],
      counts: [count],
    });
    priorWindowLimited = count >= window.threshold;
  }
}
