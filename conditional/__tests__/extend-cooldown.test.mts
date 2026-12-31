import { describe, expect, it, vi } from "vitest";
import { cacheValkeyClient } from "../../clients.mts";
import { extendCooldown } from "../../conditional.mts";
import type { GlideClient } from "@valkey/valkey-glide";

const key = () => `conditional-cooldown:{${process.pid}-${Math.random().toString(36).slice(2)}}`;

describe("extendCooldown", () => {
  it("starts and lengthens a cooldown but never shortens it", async () => {
    const k = key();
    try {
      await expect(extendCooldown(k, 20_000)).resolves.toBe(20_000);
      await expect(extendCooldown(k, 50_000)).resolves.toBe(50_000);

      const remaining = await extendCooldown(k, 1_000);
      expect(remaining).toBeGreaterThan(40_000);
      expect(remaining).toBeLessThanOrEqual(50_000);
      expect(await cacheValkeyClient.pttl(k)).toBeGreaterThan(40_000);
    } finally {
      await cacheValkeyClient.unlink([k]);
    }
  });

  it("replaces a key that has no expiry", async () => {
    const k = key();
    try {
      await cacheValkeyClient.set(k, "stray");
      await expect(extendCooldown(k, 5_000)).resolves.toBe(5_000);
      expect(await cacheValkeyClient.pttl(k)).toBeGreaterThan(0);
    } finally {
      await cacheValkeyClient.unlink([k]);
    }
  });

  it("uses the provided client and validates inputs and results", async () => {
    const invokeScript = vi.fn<GlideClient["invokeScript"]>().mockResolvedValue(12n);
    const client = { invokeScript } as unknown as GlideClient;

    await expect(extendCooldown("key", 10, { client })).resolves.toBe(12);
    expect(invokeScript).toHaveBeenCalledWith(expect.anything(), { keys: ["key"], args: ["10"] });

    await expect(extendCooldown("", 10, { client })).rejects.toThrow("key must not be empty");
    for (const ttlMs of [0, 1.5, Number.NaN]) {
      await expect(extendCooldown("key", ttlMs, { client })).rejects.toThrow(
        "ttlMs must be a positive safe integer",
      );
    }
    for (const result of ["odd", 0]) {
      invokeScript.mockResolvedValue(result);
      await expect(extendCooldown("key", 10, { client })).rejects.toThrow(
        `Unexpected cooldown result: ${result}`,
      );
    }
  });
});
