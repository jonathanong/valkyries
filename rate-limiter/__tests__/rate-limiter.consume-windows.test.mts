import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import type { GlideClient } from "@valkey/valkey-glide";
import { RateLimiter } from "../../rate-limiter.mts";
import { rateLimiterValkeyClient } from "../../clients.mts";
import { valkeyEvents } from "../../events.mts";

function makeWindows(short: { ttlSeconds: number; threshold: number }, dailyThreshold: number) {
  const id = Math.random().toString(36).slice(2);
  return [
    { prefix: "consume-windows-short", id, ...short },
    { prefix: "consume-windows-daily", id, ttlSeconds: 86_400, threshold: dailyThreshold },
  ];
}

type Windows = ReturnType<typeof makeWindows>;
const keysOf = (windows: Windows) => windows.map((window) => RateLimiter.getWindowKey(window));
const sizesOf = (windows: Windows) =>
  Promise.all(keysOf(windows).map((key) => rateLimiterValkeyClient.zcard(key)));

describe("RateLimiter.consumeWindows", () => {
  it("charges every window with its own ttl", async () => {
    const windows = makeWindows({ ttlSeconds: 10, threshold: 3 }, 5);
    try {
      expect(await RateLimiter.consumeWindows(windows)).toEqual({
        limited: false,
        counts: [1, 1],
        retryAfterMs: 0,
      });
      const [shortKey, dailyKey] = keysOf(windows);
      expect(await rateLimiterValkeyClient.ttl(shortKey!)).toBeLessThanOrEqual(10);
      expect(await rateLimiterValkeyClient.ttl(dailyKey!)).toBeGreaterThan(80_000);
    } finally {
      await rateLimiterValkeyClient.unlink(keysOf(windows));
    }
  });

  it("charges no window when either one is over budget", async () => {
    const shortFull = makeWindows({ ttlSeconds: 10, threshold: 2 }, 5);
    const dailyFull = makeWindows({ ttlSeconds: 10, threshold: 5 }, 2);
    try {
      for (const windows of [shortFull, dailyFull]) {
        await RateLimiter.consumeWindows(windows);
        const refused = await RateLimiter.consumeWindows(windows);
        expect(refused).toMatchObject({ limited: true, counts: [1, 1] });
        expect(await sizesOf(windows)).toEqual([1, 1]);
      }
    } finally {
      await rateLimiterValkeyClient.unlink([...keysOf(shortFull), ...keysOf(dailyFull)]);
    }
  });

  it("returns the longest wait across the limited windows only", async () => {
    const shortFull = makeWindows({ ttlSeconds: 10, threshold: 2 }, 5);
    const bothFull = makeWindows({ ttlSeconds: 10, threshold: 2 }, 2);
    try {
      await RateLimiter.consumeWindows(shortFull);
      const short = await RateLimiter.consumeWindows(shortFull);
      expect(short.retryAfterMs).toBeGreaterThan(8_000);
      expect(short.retryAfterMs).toBeLessThanOrEqual(10_000);

      await RateLimiter.consumeWindows(bothFull);
      const both = await RateLimiter.consumeWindows(bothFull);
      expect(both.retryAfterMs).toBeGreaterThan(86_000_000);
    } finally {
      await rateLimiterValkeyClient.unlink([...keysOf(shortFull), ...keysOf(bothFull)]);
    }
  });

  it("succeeds once retryAfterMs has elapsed", async () => {
    const windows = makeWindows({ ttlSeconds: 1, threshold: 3 }, 10);
    try {
      await RateLimiter.consumeWindows(windows);
      await sleep(300);
      await RateLimiter.consumeWindows(windows);
      const refused = await RateLimiter.consumeWindows(windows);
      expect(refused.limited).toBe(true);
      expect(refused.retryAfterMs).toBeLessThanOrEqual(700);
      await sleep(refused.retryAfterMs + 20);
      expect((await RateLimiter.consumeWindows(windows)).limited).toBe(false);
    } finally {
      await rateLimiterValkeyClient.unlink(keysOf(windows));
    }
  });

  it("refuses with the ttl as the retry when a threshold admits nothing", async () => {
    const windows = makeWindows({ ttlSeconds: 7, threshold: 1 }, 5);
    expect(await RateLimiter.consumeWindows(windows)).toEqual({
      limited: true,
      counts: [0, 0],
      retryAfterMs: 7000,
    });
  });

  it("returns an empty result without windows and rejects invalid ones", async () => {
    expect(await RateLimiter.consumeWindows([])).toEqual({
      limited: false,
      counts: [],
      retryAfterMs: 0,
    });
    const window = { prefix: "consume-windows", id: "a", ttlSeconds: 10, threshold: 2 };
    await expect(RateLimiter.consumeWindows([window, { ...window, id: "b" }])).rejects.toThrow(
      "RateLimiter windows must share one Redis Cluster hash tag",
    );
    await expect(RateLimiter.consumeWindows([window, window])).rejects.toThrow(
      "RateLimiter windows must resolve to unique Valkey keys",
    );
    for (const tag of [{ id: "}a" }, { hashTag: "}a" }]) {
      await expect(RateLimiter.consumeWindows([{ ...window, ...tag }])).rejects.toThrow(
        "RateLimiter window hash tag must not start with a closing brace",
      );
    }
    for (const ttlSeconds of [1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(RateLimiter.consumeWindows([{ ...window, ttlSeconds }])).rejects.toThrow(
        "RateLimiter window ttlSeconds must be a safe integer",
      );
    }
    for (const threshold of [Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(RateLimiter.consumeWindows([{ ...window, threshold }])).rejects.toThrow(
        "RateLimiter window threshold must be a finite number",
      );
    }
  });

  it("emits add for each window only when charged", async () => {
    const windows = makeWindows({ ttlSeconds: 10, threshold: 2 }, 5);
    const id = windows[0]!.id;
    const adds = vi.fn();
    const gets = vi.fn();
    valkeyEvents.on("rate-limiter:add", adds);
    valkeyEvents.on("rate-limiter:get", gets);
    try {
      await RateLimiter.consumeWindows(windows);
      await RateLimiter.consumeWindows(windows);
      expect(adds.mock.calls).toEqual([
        [{ prefix: "consume-windows-short", ids: [id] }],
        [{ prefix: "consume-windows-daily", ids: [id] }],
      ]);
      expect(gets).toHaveBeenCalledTimes(4);
    } finally {
      valkeyEvents.off("rate-limiter:add", adds);
      valkeyEvents.off("rate-limiter:get", gets);
      await rateLimiterValkeyClient.unlink(keysOf(windows));
    }
  });

  it("uses the provided client and fails open on an unexpected response", async () => {
    const invokeScript = vi.fn<GlideClient["invokeScript"]>().mockResolvedValue("oops");
    const client = { invokeScript } as unknown as GlideClient;
    const windows = makeWindows({ ttlSeconds: 10, threshold: 2 }, 5);
    expect(
      await RateLimiter.consumeWindows(windows, {
        client,
        inflightRetryAttempts: 1,
        inflightRetryDelayMs: 1,
      }),
    ).toEqual({ limited: false, counts: [0, 0], retryAfterMs: 0 });
    expect(invokeScript).toHaveBeenCalledTimes(1);
  });
});
