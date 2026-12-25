import { INVALIDATION_MARKER_TTL_SECONDS } from "./constants.mts";

/**
 * Identifies the last invalidation a read saw for its key: the marker's token, `null` when there was
 * no marker, or `undefined` when the read failed and the state is unknown.
 */
export type InvalidationToken = string | null | undefined;

type InFlightLoad = {
  invalidationToken: InvalidationToken;
  prefixInvalidations: number;
  startedAt: number;
  promise: Promise<unknown>;
};

// Prefix invalidation is static and cannot reach the cache instances, so each one stops new callers
// from joining any load already running in this process.
let prefixInvalidations = 0;

export function recordPrefixInvalidation(): void {
  prefixInvalidations++;
}

/** Shares one load per serialized key between the callers of one cache instance. */
export class InFlightLoads {
  private loads = new Map<string, InFlightLoad>();

  /**
   * Joins the running load for the key, or starts one. A caller joins only a load that started from
   * the same invalidation state, so it never receives a value read before an invalidation it can see. A load older than the
   * marker's TTL is not joined, because the marker of an invalidation since then may have expired.
   */
  share<T>(
    serializedKey: string,
    invalidationToken: InvalidationToken,
    load: () => Promise<T>,
  ): Promise<T> {
    const running = this.loads.get(serializedKey);
    if (
      running !== undefined &&
      running.invalidationToken === invalidationToken &&
      running.prefixInvalidations === prefixInvalidations &&
      performance.now() - running.startedAt < INVALIDATION_MARKER_TTL_SECONDS * 1000
    ) {
      return running.promise as Promise<T>;
    }
    // Deferred so that an invalidation made synchronously by the load finds it registered.
    const promise = Promise.resolve().then(load);
    const started: InFlightLoad = {
      invalidationToken,
      prefixInvalidations,
      startedAt: performance.now(),
      promise,
    };
    this.loads.set(serializedKey, started);
    const clear = () => {
      if (this.loads.get(serializedKey) === started) this.loads.delete(serializedKey);
    };
    promise.then(clear, clear);
    return promise;
  }

  /** Stops later callers from joining the running loads; callers already waiting still get them. */
  forget(serializedKeys: readonly string[]): void {
    for (const serializedKey of serializedKeys) this.loads.delete(serializedKey);
  }
}
