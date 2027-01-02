import { describe, expect, it, vi } from "vitest";
import type { GlideClient } from "@valkey/valkey-glide";
import { RateLimiter } from "../../rate-limiter.mts";
import { valkeyEvents } from "../../events.mts";
import { ageEntries } from "./rate-limiter.test-helper.mts";

function makeLimiter(ttlSeconds = 10) {
  return new RateLimiter({ prefix: `once${Math.random().toString(36).slice(2)}`, ttlSeconds });
}

describe("RateLimiter.consumeOnce", () => {
  it("charges a retry once and admits it after the window has filled", async () => {
    const limiter = makeLimiter();
    try {
      const first = await limiter.consumeOnce("a", "job-1", { threshold: 3 });
      expect(first).toEqual({ limited: false, count: 1, retryAfterMs: 0, replayed: false });
      await limiter.consumeOnce("a", "job-2", { threshold: 3 });
      expect((await limiter.consumeOnce("a", "job-3", { threshold: 3 })).limited).toBe(true);

      const retry = await limiter.consumeOnce("a", "job-1", { threshold: 3 });
      expect(retry).toEqual({ limited: false, count: 2, retryAfterMs: 0, replayed: true });
      expect(await limiter.get(["a"])).toEqual([2]);
    } finally {
      await limiter.invalidate();
    }
  });

  it("shares one budget with consume", async () => {
    const limiter = makeLimiter();
    try {
      await limiter.consume(["a"], { threshold: 4, cost: 2 });
      expect((await limiter.consumeOnce("a", "job-1", { threshold: 4 })).limited).toBe(false);
      expect((await limiter.consumeOnce("a", "job-2", { threshold: 4 })).limited).toBe(true);
    } finally {
      await limiter.invalidate();
    }
  });

  it("admits a refused charge once retryAfterMs has elapsed", async () => {
    const limiter = makeLimiter(60);
    try {
      await limiter.consumeOnce("a", "job-1", { threshold: 3 });
      await ageEntries([limiter.getKey("a")], 20_000);
      await limiter.consumeOnce("a", "job-2", { threshold: 3 });
      const refused = await limiter.consumeOnce("a", "job-3", { threshold: 3 });
      expect(refused).toMatchObject({ limited: true, count: 2, replayed: false });
      // Only the first charge must expire
      expect(refused.retryAfterMs).toBeGreaterThan(0);
      expect(refused.retryAfterMs).toBeLessThanOrEqual(40_000);
      await ageEntries([limiter.getKey("a")], refused.retryAfterMs);
      expect((await limiter.consumeOnce("a", "job-3", { threshold: 3 })).limited).toBe(false);
    } finally {
      await limiter.invalidate();
    }
  });

  it("repeats a recorded refusal until it expires", async () => {
    const limiter = makeLimiter();
    const options = { threshold: 2, ttlSeconds: 60, recordRefusals: true };
    try {
      await limiter.consumeOnce("a", "job-1", options);
      await ageEntries([limiter.getKey("a")], 30_000);
      expect(await limiter.consumeOnce("a", "job-2", options)).toEqual({
        limited: true,
        count: 2,
        retryAfterMs: 60_000,
        replayed: false,
      });
      // The admitted charge has expired, so only the recorded refusal can refuse the retry.
      await ageEntries([limiter.getKey("a")], 40_000);
      const retry = await limiter.consumeOnce("a", "job-2", options);
      expect(retry).toMatchObject({ limited: true, count: 1, replayed: true });
      expect(retry.retryAfterMs).toBeGreaterThan(0);
      expect(retry.retryAfterMs).toBeLessThanOrEqual(20_000);
      await ageEntries([limiter.getKey("a")], retry.retryAfterMs);
      expect(await limiter.consumeOnce("a", "job-2", options)).toMatchObject({
        limited: false,
        replayed: false,
      });
    } finally {
      await limiter.invalidate();
    }
  });

  it("refuses with the ttl as the retry when the threshold admits nothing", async () => {
    const limiter = makeLimiter(7);
    try {
      expect(await limiter.consumeOnce("a", "job-1", { threshold: 1 })).toEqual({
        limited: true,
        count: 0,
        retryAfterMs: 7000,
        replayed: false,
      });
    } finally {
      await limiter.invalidate();
    }
  });

  it("rejects an empty id or charge id and an invalid threshold or TTL", async () => {
    const limiter = makeLimiter();
    await expect(limiter.consumeOnce("", "job", { threshold: 2 })).rejects.toThrow(
      "RateLimiter.consumeOnce: id must not be empty",
    );
    await expect(limiter.consumeOnce("a", "", { threshold: 2 })).rejects.toThrow(
      "RateLimiter.consumeOnce: chargeId must not be empty",
    );
    for (const ttlSeconds of [0, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(limiter.consumeOnce("a", "job", { threshold: 2, ttlSeconds })).rejects.toThrow(
        "RateLimiter.consumeOnce: ttlSeconds must be a positive safe integer",
      );
    }
    for (const threshold of [0, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(limiter.consumeOnce("a", "job", { threshold })).rejects.toThrow(
        "RateLimiter.consumeOnce: threshold must be a finite number greater than 0",
      );
    }
  });

  it("emits add only when an entry is recorded", async () => {
    const limiter = makeLimiter();
    const adds = vi.fn();
    const gets = vi.fn();
    valkeyEvents.on("rate-limiter:add", adds);
    valkeyEvents.on("rate-limiter:get", gets);
    try {
      await limiter.consumeOnce("a", "job-1", { threshold: 2 });
      await limiter.consumeOnce("a", "job-1", { threshold: 2 });
      await limiter.consumeOnce("a", "job-2", { threshold: 2 });
      expect(adds).toHaveBeenCalledTimes(1);
      expect(adds).toHaveBeenCalledWith({ prefix: limiter.prefix, ids: ["a"] });
      await limiter.consumeOnce("a", "job-2", { threshold: 2, recordRefusals: true });
      expect(adds).toHaveBeenCalledTimes(2);
      expect(gets).toHaveBeenCalledTimes(4);
      expect(gets).toHaveBeenLastCalledWith({ prefix: limiter.prefix, ids: ["a"], counts: [2] });
    } finally {
      valkeyEvents.off("rate-limiter:add", adds);
      valkeyEvents.off("rate-limiter:get", gets);
      await limiter.invalidate();
    }
  });

  it("fails open on an unexpected Valkey response", async () => {
    const client = { invokeScript: () => Promise.resolve("oops") } as unknown as GlideClient;
    const limiter = new RateLimiter({ prefix: "once-malformed", ttlSeconds: 10, client });
    expect(await limiter.consumeOnce("a", "job", { threshold: 1 })).toEqual({
      limited: false,
      count: 0,
      retryAfterMs: 0,
      replayed: false,
    });
  });
});
