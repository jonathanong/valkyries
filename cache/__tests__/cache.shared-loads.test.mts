import type { GlideClient } from "@valkey/valkey-glide";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ValkeyCache } from "../../cache.mts";
import { cacheValkeyClient } from "../../clients.mts";
import { cacheDeleteWithInvalidationScript } from "../constants.mts";
import { setValkeyErrorHandler } from "../../errors.mts";

function uniqueKey(label: string) {
  return `shared-${label}-${Math.random().toString(36).slice(2)}`;
}

function makeCache(client?: GlideClient) {
  return new ValkeyCache({
    prefix: "shared-loads",
    ttlSeconds: 10,
    client,
    inflightRetryAttempts: 1,
  });
}

/** A fetch function whose calls stay pending until the test settles them. */
function controlledFetch() {
  const calls: Array<PromiseWithResolvers<string>> = [];
  const fetch = vi.fn((_key: string) => {
    const call = Promise.withResolvers<string>();
    calls.push(call);
    return call.promise;
  });
  return { fetch, calls };
}

/** Starts reads and waits until each has missed in Valkey and either joined or started a load. */
async function startReads(cache: ValkeyCache, read: () => Promise<string | null>, count: number) {
  const share = vi.spyOn(cache["inFlightLoads"], "share");
  const reads = Array.from({ length: count }, read);
  await vi.waitFor(() => {
    if (share.mock.calls.length < count) throw new Error("reads have not reached the load yet");
  });
  share.mockRestore();
  return reads;
}

describe("cache.shared-loads", () => {
  afterEach(() => {
    setValkeyErrorHandler(() => {});
  });

  it("calls fn once for concurrent misses of one key", async () => {
    const cache = makeCache();
    const key = uniqueKey("once");
    const { fetch, calls } = controlledFetch();
    const read = cache.cacheGetByAny(fetch);

    const reads = await startReads(cache, () => read(key), 5);
    calls[0]!.resolve("value");

    await expect(Promise.all(reads)).resolves.toEqual(Array(5).fill("value"));
    expect(fetch).toHaveBeenCalledOnce();
    await cache.delete(key);
  });

  it("rejects every waiter and loads again on the next call", async () => {
    const cache = makeCache();
    const key = uniqueKey("reject");
    const { fetch, calls } = controlledFetch();
    const read = cache.cacheGetByAny(fetch);

    const reads = await startReads(cache, () => read(key), 3);
    const settled = Promise.allSettled(reads);
    const failure = new Error("source failed");
    calls[0]!.reject(failure);
    expect(await settled).toEqual(Array(3).fill({ status: "rejected", reason: failure }));

    const [retry] = await startReads(cache, () => read(key), 1);
    calls[1]!.resolve("recovered");
    await expect(retry).resolves.toBe("recovered");
    await cache.delete(key);
  });

  it("loads different keys in parallel", async () => {
    const cache = makeCache();
    const keys = [uniqueKey("a"), uniqueKey("b")];
    const { fetch, calls } = controlledFetch();
    const read = cache.cacheGetByAny(fetch);

    const remaining = [...keys];
    const reads = await startReads(cache, () => read(remaining.shift()!), 2);

    expect(fetch.mock.calls.map(([key]) => key).sort()).toEqual([...keys].sort());
    for (const call of calls) call.resolve("value");
    await Promise.all(reads);
    await cache.delete(...keys);
  });

  // The other instance stands in for another process: it shares only Valkey with the reader.
  it.each<[string, (cache: ValkeyCache, key: string) => Promise<unknown>]>([
    ["delete()", (cache, key) => cache.delete(key)],
    ["delete() on another instance", (_cache, key) => makeCache().delete(key)],
    ["deleteFromCaches()", (cache, key) => ValkeyCache.deleteFromCaches([{ cache, keys: [key] }])],
    ["invalidate()", (cache) => cache.invalidate()],
  ])("does not join a load that started before %s", async (_name, invalidate) => {
    const cache = makeCache();
    const key = uniqueKey("invalidated");
    const { fetch, calls } = controlledFetch();
    const read = cache.cacheGetByAny(fetch);

    // Two rounds, so the second invalidation has to be told apart from the first one's marker.
    const [first] = await startReads(cache, () => read(key), 1);
    await invalidate(cache, key);
    const [second] = await startReads(cache, () => read(key), 1);
    await invalidate(cache, key);
    const [third] = await startReads(cache, () => read(key), 1);

    expect(calls).toHaveLength(3);
    calls[2]!.resolve("v3");
    calls[1]!.resolve("v2");
    calls[0]!.resolve("v1");
    await expect(Promise.all([first, second, third])).resolves.toEqual(["v1", "v2", "v3"]);
    await cache.delete(key);
  });

  it("keeps sharing a newer load after the one it replaced settles", async () => {
    const cache = makeCache();
    const key = uniqueKey("replaced");
    const { fetch, calls } = controlledFetch();
    const read = cache.cacheGetByAny(fetch);

    const [first] = await startReads(cache, () => read(key), 1);
    await cache.delete(key);
    const [second] = await startReads(cache, () => read(key), 1);
    calls[0]!.resolve("old");
    await first;
    const [third] = await startReads(cache, () => read(key), 1);
    calls[1]!.resolve("new");

    await expect(Promise.all([second, third])).resolves.toEqual(["new", "new"]);
    expect(fetch).toHaveBeenCalledTimes(2);
    await cache.delete(key);
  });

  it("does not join a load that may have outlived the marker of a delete", async () => {
    const cache = makeCache();
    const key = uniqueKey("expired-marker");
    const { fetch, calls } = controlledFetch();
    const read = cache.cacheGetByAny(fetch);

    const [first] = await startReads(cache, () => read(key), 1);
    await makeCache().delete(key);
    await cacheValkeyClient.unlink([`cache:${cache.prefix}:invalidation:{${key}}`]);
    const later = performance.now() + 60_000;
    const clock = vi.spyOn(performance, "now").mockReturnValue(later);
    let second: Promise<string | null> | undefined;
    try {
      [second] = await startReads(cache, () => read(key), 1);
    } finally {
      clock.mockRestore();
    }

    expect(calls).toHaveLength(2);
    calls[0]!.resolve("old");
    calls[1]!.resolve("new");
    await expect(Promise.all([first, second])).resolves.toEqual(["old", "new"]);
    await cache.delete(key);
  });

  it("does not join a load whose fn invalidates the cache synchronously", async () => {
    const cache = makeCache();
    const key = uniqueKey("sync-invalidate");
    const { fetch, calls } = controlledFetch();
    let invalidation: Promise<void> | undefined;
    const read = cache.cacheGetByAny((id: string) => {
      invalidation ??= cache.invalidate();
      return fetch(id);
    });

    const [first] = await startReads(cache, () => read(key), 1);
    await invalidation;
    const [second] = await startReads(cache, () => read(key), 1);

    expect(calls).toHaveLength(2);
    calls[0]!.resolve("old");
    calls[1]!.resolve("new");
    await expect(Promise.all([first, second])).resolves.toEqual(["old", "new"]);
    await cache.delete(key);
  });

  it.each<[string, (cache: ValkeyCache) => Promise<unknown>]>([
    ["delete()", (cache) => cache.delete("key")],
    ["deleteFromCaches()", (cache) => ValkeyCache.deleteFromCaches([{ cache, keys: ["key"] }])],
    ["invalidate()", (cache) => cache.invalidate()],
  ])("does not join a load that started while %s was running", async (_name, invalidate) => {
    const running = Promise.withResolvers<void>();
    const client = {
      invokeScript: async (script: unknown) => {
        if (script !== cacheDeleteWithInvalidationScript) throw new Error("reads are failing");
        await running.promise;
        return 1;
      },
      scan: async () => {
        await running.promise;
        return ["0", []];
      },
    };
    const cache = makeCache(client as unknown as GlideClient);
    const { fetch, calls } = controlledFetch();
    const read = cache.cacheGetByAny(fetch);

    const invalidation = invalidate(cache);
    const [during] = await startReads(cache, () => read("key"), 1);
    running.resolve();
    await invalidation;
    const [after] = await startReads(cache, () => read("key"), 1);

    expect(calls).toHaveLength(2);
    calls[0]!.resolve("old");
    calls[1]!.resolve("new");
    await expect(Promise.all([during, after])).resolves.toEqual(["old", "new"]);
  });

  it("shares the fallback load when Valkey reads fail, until the key is deleted", async () => {
    setValkeyErrorHandler(() => {});
    const invokeScript = () => Promise.reject(new Error("Valkey is down"));
    const cache = makeCache({ invokeScript } as unknown as GlideClient);
    const { fetch, calls } = controlledFetch();
    const read = cache.cacheGetByAny(fetch);

    const before = await startReads(cache, () => read("key"), 3);
    expect(fetch).toHaveBeenCalledOnce();
    await expect(cache.delete("key")).rejects.toThrow("Valkey is down");
    const [after] = await startReads(cache, () => read("key"), 1);

    expect(calls).toHaveLength(2);
    calls[0]!.resolve("old");
    calls[1]!.resolve("new");
    await expect(Promise.all(before)).resolves.toEqual(["old", "old", "old"]);
    await expect(after).resolves.toBe("new");
  });
});
