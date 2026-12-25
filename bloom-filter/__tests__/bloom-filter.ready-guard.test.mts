import type { GlideClient } from "@valkey/valkey-glide";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  bloomRebuildTokenKey,
  invalidateBloomReadyAfterFailedAdd,
  publishBloomReadyAfterRebuild,
  publishBloomReadyMarkersIfUnchanged,
} from "../../bloom-filter.mts";
import { cacheValkeyClient } from "../../clients.mts";
import { setValkeyErrorHandler } from "../../errors.mts";

let readyKey: string;
let secondReadyKey: string;
let tokenKey: string;
const requestRebuild = vi.fn<() => Promise<void>>();
const onError = vi.fn<(error: Error) => void>();

beforeEach(() => {
  readyKey = `test-ready-guard:${crypto.randomUUID()}`;
  secondReadyKey = `${readyKey}:second`;
  tokenKey = bloomRebuildTokenKey(readyKey);
  requestRebuild.mockReset().mockResolvedValue();
  onError.mockReset();
  setValkeyErrorHandler(onError);
});

afterEach(async () => {
  setValkeyErrorHandler(() => {});
  await cacheValkeyClient.unlink([readyKey, secondReadyKey, tokenKey]);
});

describe("publishBloomReadyAfterRebuild", () => {
  it("publishes every marker and removes the token", async () => {
    let tokenTtl: number | undefined;
    await publishBloomReadyAfterRebuild({
      tokenKey,
      readyKeys: [readyKey, secondReadyKey],
      ttlSeconds: 500,
      tokenTtlSeconds: 900,
      rebuild: async () => {
        tokenTtl = await cacheValkeyClient.ttl(tokenKey);
        expect(await cacheValkeyClient.exists([readyKey])).toBe(0);
      },
      requestRebuild,
    });

    expect(tokenTtl).toBeGreaterThan(890);
    expect(await cacheValkeyClient.mget([readyKey, secondReadyKey, tokenKey])).toEqual([
      "1",
      "1",
      null,
    ]);
    expect(await cacheValkeyClient.ttl(readyKey)).toBeGreaterThan(490);
    expect(requestRebuild).not.toHaveBeenCalled();
  });

  it("requests another rebuild when an add failed during this one", async () => {
    const requestAfterFailedAdd = vi.fn<() => Promise<void>>().mockResolvedValue();
    await publishBloomReadyAfterRebuild({
      tokenKey,
      readyKeys: [readyKey],
      rebuild: () =>
        invalidateBloomReadyAfterFailedAdd({
          readyKeys: [readyKey],
          tokenKey,
          requestRebuild: requestAfterFailedAdd,
        }),
      requestRebuild,
    });

    expect(await cacheValkeyClient.exists([readyKey])).toBe(0);
    expect(requestAfterFailedAdd).toHaveBeenCalledOnce();
    expect(requestRebuild).toHaveBeenCalledOnce();
  });

  it("leaves the token of a newer rebuild in place", async () => {
    await publishBloomReadyAfterRebuild({
      tokenKey,
      readyKeys: [readyKey],
      rebuild: () => cacheValkeyClient.set(tokenKey, "newer"),
      requestRebuild,
    });

    expect(await cacheValkeyClient.mget([readyKey, tokenKey])).toEqual([null, "newer"]);
    expect(requestRebuild).toHaveBeenCalledOnce();
  });

  it("propagates a rebuild failure without publishing", async () => {
    await expect(
      publishBloomReadyAfterRebuild({
        tokenKey,
        readyKeys: [readyKey],
        rebuild: () => Promise.reject(new Error("source failed")),
        requestRebuild,
      }),
    ).rejects.toThrow("source failed");
    expect(await cacheValkeyClient.exists([readyKey])).toBe(0);
  });

  it("rejects invalid options before rebuilding", async () => {
    const rebuild = vi.fn<() => Promise<void>>();
    const options = { tokenKey, readyKeys: [readyKey], rebuild, requestRebuild };
    await expect(publishBloomReadyAfterRebuild({ ...options, readyKeys: [] })).rejects.toThrow(
      "readyKeys must not be empty",
    );
    await expect(publishBloomReadyAfterRebuild({ ...options, ttlSeconds: 0 })).rejects.toThrow(
      "ttlSeconds must be a positive integer",
    );
    await expect(
      publishBloomReadyAfterRebuild({ ...options, tokenTtlSeconds: 1.5 }),
    ).rejects.toThrow("tokenTtlSeconds must be a positive integer");
    expect(rebuild).not.toHaveBeenCalled();
  });
});

describe("publishBloomReadyMarkersIfUnchanged", () => {
  it("compares a caller-owned guard and keeps it", async () => {
    const options = { guardKey: tokenKey, readyKeys: [readyKey], value: "marker" };
    await cacheValkeyClient.set(tokenKey, "2");

    expect(await publishBloomReadyMarkersIfUnchanged({ ...options, expected: "1" })).toBe(false);
    expect(await cacheValkeyClient.exists([readyKey])).toBe(0);

    expect(await publishBloomReadyMarkersIfUnchanged({ ...options, expected: "2" })).toBe(true);
    expect(await cacheValkeyClient.mget([readyKey, tokenKey])).toEqual(["marker", "2"]);
    expect(await cacheValkeyClient.ttl(readyKey)).toBe(-1);
  });

  it('treats an absent guard as "0"', async () => {
    expect(
      await publishBloomReadyMarkersIfUnchanged({
        guardKey: tokenKey,
        expected: "0",
        readyKeys: [readyKey],
      }),
    ).toBe(true);
    expect(await cacheValkeyClient.get(readyKey)).toBe("1");
  });
});

describe("invalidateBloomReadyAfterFailedAdd", () => {
  it("unlinks every given marker and requests one rebuild", async () => {
    await cacheValkeyClient.set(readyKey, "1");
    await cacheValkeyClient.set(secondReadyKey, "1");
    const result = await invalidateBloomReadyAfterFailedAdd({
      readyKeys: [readyKey, secondReadyKey],
      tokenKey,
      requestRebuild,
    });
    expect(result).toEqual({ status: "done" });
    expect(await cacheValkeyClient.exists([readyKey, secondReadyKey])).toBe(0);
    expect(requestRebuild).toHaveBeenCalledOnce();
  });

  it("requests nothing when the filter was never ready and no rebuild is running", async () => {
    expect(
      await invalidateBloomReadyAfterFailedAdd({ readyKeys: [readyKey], tokenKey, requestRebuild }),
    ).toEqual({ status: "done" });
    expect(requestRebuild).not.toHaveBeenCalled();
  });

  it("requests a rebuild without waiting for it when the unlink fails", async () => {
    const error = new Error("unlink failed");
    const client = { unlink: vi.fn().mockRejectedValue(error) } as unknown as GlideClient;
    requestRebuild.mockReturnValue(new Promise(() => {}));
    const result = await invalidateBloomReadyAfterFailedAdd({
      readyKeys: [readyKey],
      tokenKey,
      requestRebuild,
      client,
    });
    expect(result).toEqual({ status: "unlink-failed", error });
    expect(requestRebuild).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledExactlyOnceWith(error);
  });

  it("reports a failed rebuild request", async () => {
    const error = new Error("queue failed");
    await cacheValkeyClient.set(readyKey, "1");
    requestRebuild.mockRejectedValue(error);
    expect(
      await invalidateBloomReadyAfterFailedAdd({ readyKeys: [readyKey], tokenKey, requestRebuild }),
    ).toEqual({ status: "rebuild-request-failed", error });
    expect(await cacheValkeyClient.exists([readyKey])).toBe(0);
    expect(onError).toHaveBeenCalledExactlyOnceWith(error);
  });

  it("still requests a rebuild when the error handler throws", async () => {
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    onError.mockImplementation(() => {
      throw new Error("handler failed");
    });
    const client = {
      unlink: vi.fn().mockRejectedValue(new Error("unlink failed")),
    } as unknown as GlideClient;
    try {
      await invalidateBloomReadyAfterFailedAdd({
        readyKeys: [readyKey],
        tokenKey,
        requestRebuild,
        client,
      });
      expect(requestRebuild).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledOnce();
    } finally {
      warn.mockRestore();
    }
  });
});
