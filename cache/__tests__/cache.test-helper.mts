import { vi } from "vitest";
import type { ValkeyCache } from "../../cache.mts";
import { cacheValkeyClient } from "../../clients.mts";

/** Resolves once the detached write of every key has reached Valkey, cached nulls included. */
export async function waitForCached<K>(cache: ValkeyCache<K>, ...keys: K[]): Promise<void> {
  for (const key of keys) {
    await vi.waitFor(
      async () => {
        if ((await cacheValkeyClient.exists([cache.getKey(key)])) === 1) return;
        throw new Error(`${cache.getKey(key)} was not cached`);
      },
      { timeout: 10_000, interval: 5 },
    );
  }
}

/** A runBackgroundRefresh option that records each refresh, so a test can await its write. */
export function trackRefreshes() {
  const refreshes: Promise<void>[] = [];
  const runBackgroundRefresh = (refresh: () => Promise<void>) => {
    const running = refresh();
    refreshes.push(running);
    return running;
  };
  return { refreshes, runBackgroundRefresh };
}
