import assert from "node:assert";
import { randomUUID } from "node:crypto";
import { TimeUnit, type GlideClient } from "@valkey/valkey-glide";
import { cacheValkeyClient } from "../clients.mts";
import { handleValkeyError } from "../errors.mts";
import { retrySaturationError } from "../retry.mts";
import { bloomFilterPublishReadyIfUnchangedScript } from "./scripts.mts";

// Longer than any rebuild should run. It only bounds the token a dead rebuild leaves behind.
const DEFAULT_TOKEN_TTL_SECONDS = 60 * 60 * 24 * 7;

type BloomReadyMarkers = {
  /** Marker keys to set, as read by `existsIfReady()`, `mexistsIfReady()` and `isReady()`. */
  readyKeys: string[];
  /** Marker value. Defaults to `"1"`. */
  value?: string;
  /** Marker TTL in seconds. Omit it for markers that do not expire. */
  ttlSeconds?: number;
  /** Optional Valkey client. Defaults to the package cache client. */
  client?: GlideClient;
};

export type PublishBloomReadyMarkersIfUnchangedOptions = BloomReadyMarkers & {
  /** The key that must be unchanged since the rebuild read its source. */
  guardKey: string;
  /** The guard value read before the rebuild read its source; `"0"` when the guard was absent. */
  expected: string;
  /** Unlink the guard once the markers are published. Defaults to `false`. */
  unlinkGuard?: boolean;
};

export type PublishBloomReadyAfterRebuildOptions = BloomReadyMarkers & {
  /** The rebuild token key, such as `bloomRebuildTokenKey(readyKey)`. */
  tokenKey: string;
  /** Bounds the token a dead rebuild leaves behind; must exceed the longest rebuild. Defaults to 7 days. */
  tokenTtlSeconds?: number;
  /** Reads the source and rebuilds the filter. */
  rebuild: () => Promise<unknown>;
  /** Asks for another rebuild, which must still run when one is already running. */
  requestRebuild: () => Promise<unknown>;
};

export type InvalidateBloomReadyAfterFailedAddOptions = {
  /** Every marker that covers the items that were not added. */
  readyKeys: string[];
  /** The same token key that the rebuild uses. */
  tokenKey: string;
  /** Asks for another rebuild, which must still run when one is already running. */
  requestRebuild: () => Promise<unknown>;
  /** Optional Valkey client. Defaults to the package cache client. */
  client?: GlideClient;
};

/**
 * What a failed add still needs. After `unlink-failed` the filter can report a stored item as absent.
 * After `rebuild-request-failed` it is unready, with no rebuild requested to make it ready again.
 */
export type BloomInvalidationResult =
  | { status: "done" }
  | { status: "unlink-failed"; error: unknown }
  | { status: "rebuild-request-failed"; error: unknown };

export function bloomRebuildTokenKey(readyKey: string): string {
  return `${readyKey}:rebuild-token`;
}

/** Atomically sets the ready markers if the guard still holds `expected`. Returns whether it did. */
export async function publishBloomReadyMarkersIfUnchanged(
  options: PublishBloomReadyMarkersIfUnchangedOptions,
): Promise<boolean> {
  const { client = cacheValkeyClient, guardKey, expected, readyKeys, value = "1" } = options;
  assertMarkers(options);
  const published = await retrySaturationError(() =>
    client.invokeScript(bloomFilterPublishReadyIfUnchangedScript, {
      keys: [guardKey, ...readyKeys],
      args: [expected, value, String(options.ttlSeconds ?? 0), options.unlinkGuard ? "1" : "0"],
    }),
  );
  return Number(published) === 1;
}

/**
 * Rebuilds a filter, then publishes its ready markers only if no add failed meanwhile. The token is
 * stored before `rebuild` reads the source, and `invalidateBloomReadyAfterFailedAdd()` unlinks it.
 * When the markers cannot be published, `requestRebuild` is called instead. Errors are thrown.
 */
export async function publishBloomReadyAfterRebuild(
  options: PublishBloomReadyAfterRebuildOptions,
): Promise<void> {
  const {
    client = cacheValkeyClient,
    tokenKey,
    tokenTtlSeconds = DEFAULT_TOKEN_TTL_SECONDS,
  } = options;
  assertMarkers(options);
  assertTtl(tokenTtlSeconds, "tokenTtlSeconds");
  const token = randomUUID();
  await retrySaturationError(() =>
    client.set(tokenKey, token, { expiry: { type: TimeUnit.Seconds, count: tokenTtlSeconds } }),
  );
  await options.rebuild();
  const published = await publishBloomReadyMarkersIfUnchanged({
    client,
    guardKey: tokenKey,
    expected: token,
    readyKeys: options.readyKeys,
    value: options.value,
    ttlSeconds: options.ttlSeconds,
    unlinkGuard: true,
  });
  if (!published) await options.requestRebuild();
}

/**
 * Call after `addOrThrow()` fails. Unlinks the ready markers and the token of any running rebuild,
 * then calls `requestRebuild` if any of them existed. It is one `UNLINK`, which Valkey still accepts when
 * it is out of memory and refuses the writes that made the add fail. If the unlink fails, the
 * rebuild is requested without waiting for it. Never throws: errors go to the Valkey error handler,
 * and the result names the step that failed so the caller can retry it.
 */
export async function invalidateBloomReadyAfterFailedAdd(
  options: InvalidateBloomReadyAfterFailedAddOptions,
): Promise<BloomInvalidationResult> {
  const { client = cacheValkeyClient, readyKeys, tokenKey } = options;
  const requestRebuild = async (): Promise<BloomInvalidationResult> => {
    try {
      await options.requestRebuild();
      return { status: "done" };
    } catch (error) {
      report(error);
      return { status: "rebuild-request-failed", error };
    }
  };
  try {
    const removed = await retrySaturationError(() => client.unlink([...readyKeys, tokenKey]));
    return removed > 0 ? await requestRebuild() : { status: "done" };
  } catch (error) {
    report(error);
    void requestRebuild();
    return { status: "unlink-failed", error };
  }
}

function report(error: unknown): void {
  try {
    handleValkeyError(error);
  } catch (cause) {
    // A throwing error handler must not stop the rebuild request or reject the caller.
    process.emitWarning(
      new AggregateError([error, cause], "Valkey error handler threw", { cause }),
    );
  }
}

function assertMarkers({ readyKeys, ttlSeconds }: BloomReadyMarkers): void {
  assert(readyKeys.length > 0, "readyKeys must not be empty");
  if (ttlSeconds !== undefined) assertTtl(ttlSeconds, "ttlSeconds");
}

function assertTtl(ttl: number, name: string): void {
  assert(Number.isSafeInteger(ttl) && ttl > 0, `${name} must be a positive integer`);
}
