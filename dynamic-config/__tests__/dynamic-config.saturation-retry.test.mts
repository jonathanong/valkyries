/**
 * Unit coverage for DynamicConfig's inflight-saturation retry command boundaries.
 * The subscription lifecycle is deliberately mocked: it is not a storage command.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GlideClient } from "@valkey/valkey-glide";

const clients = vi.hoisted(() => ({
  addPubSubMessageHandler: vi.fn(),
  dynamicConfigValkeyClient: {},
  ensureDynamicConfigValkeySubscriptionClient: vi.fn(),
  removePubSubMessageHandler: vi.fn(),
}));

vi.mock("../../clients.mts", () => clients);

import { config as packageConfig } from "../../config.mts";
import { DynamicConfig, dynamicConfigs } from "../../dynamic-config.mts";
import { setValkeyErrorHandler } from "../../errors.mts";

type CommandClient = {
  client: GlideClient;
  hgetall: ReturnType<typeof vi.fn>;
  invokeScript: ReturnType<typeof vi.fn>;
};

function makeClient({
  reads = [],
  writes = [],
}: {
  reads?: unknown[];
  writes?: unknown[];
} = {}): CommandClient {
  let readIndex = 0;
  let writeIndex = 0;
  const next = (responses: unknown[], index: number, fallback: unknown) =>
    index < responses.length ? responses[index] : fallback;
  const hgetall = vi.fn(() => {
    const response = next(reads, readIndex++, []);
    return response instanceof Error ? Promise.reject(response) : Promise.resolve(response);
  });
  const invokeScript = vi.fn(() => {
    const response = next(writes, writeIndex++, null);
    return response instanceof Error ? Promise.reject(response) : Promise.resolve(response);
  });

  return {
    client: { hgetall, invokeScript } as unknown as GlideClient,
    hgetall,
    invokeScript,
  };
}

function createDynamicConfig(client: GlideClient, retryOptions = {}) {
  return new DynamicConfig({
    key: `retry-${crypto.randomUUID()}`,
    fieldTypes: { name: "string" },
    defaultFields: { name: "default" },
    client,
    ...retryOptions,
  });
}

describe("DynamicConfig.saturation-retry", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    clients.ensureDynamicConfigValkeySubscriptionClient.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    await Promise.all([...dynamicConfigs].map((dynamicConfig) => dynamicConfig.close()));
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it("retries a saturated HGETALL during initialization and then applies defaults", async () => {
    const { client, hgetall, invokeScript } = makeClient({
      reads: [
        new Error("Reached maximum inflight requests"),
        new Error("Reached maximum inflight requests"),
        [],
      ],
    });
    const dynamicConfig = createDynamicConfig(client, {
      inflightRetryAttempts: 3,
      inflightRetryDelayMs: 1,
    });

    const initialization = dynamicConfig.waitForInitialization();
    await vi.advanceTimersByTimeAsync(10);
    await initialization;

    expect(hgetall).toHaveBeenCalledTimes(3);
    expect(invokeScript).not.toHaveBeenCalled();
    expect(dynamicConfig.getFields()).toEqual({ name: "default" });
  });

  it("retries the initialization scripts that fill missing fields", async () => {
    const { client, invokeScript } = makeClient({
      reads: [[]],
      writes: [
        new Error("Reached maximum inflight requests"),
        "generation",
        new Error("Reached maximum inflight requests"),
        [null],
      ],
    });
    const dynamicConfig = createDynamicConfig(client, {
      loadMissingFields: async () => ({}),
      inflightRetryAttempts: 2,
      inflightRetryDelayMs: 1,
    });

    const initialization = dynamicConfig.waitForInitialization();
    await vi.advanceTimersByTimeAsync(10);
    await initialization;

    expect(invokeScript).toHaveBeenCalledTimes(4);
    expect(dynamicConfig.getFields()).toEqual({ name: "default" });
  });

  it("uses the package retry defaults when options are omitted", async () => {
    const { client } = makeClient({ reads: [[{ field: "name", value: "stored" }]] });
    const dynamicConfig = createDynamicConfig(client);

    await dynamicConfig.waitForInitialization();

    const internal = dynamicConfig as unknown as {
      inflightRetryAttempts: number;
      inflightRetryDelayMs: number;
    };
    expect(internal.inflightRetryAttempts).toBe(packageConfig.inflight_retry_attempts);
    expect(internal.inflightRetryDelayMs).toBe(packageConfig.inflight_retry_delay_ms);
  });

  it("honors explicit retry attempts and delay for a saturated HGETALL", async () => {
    const timeouts: number[] = [];
    const originalSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation((fn: () => void, ms?: number) => {
      timeouts.push(ms ?? 0);
      return originalSetTimeout(fn, ms);
    });

    const { client, hgetall } = makeClient({
      reads: [
        new Error("Reached maximum inflight requests"),
        new Error("Reached maximum inflight requests"),
      ],
    });
    const dynamicConfig = createDynamicConfig(client, {
      inflightRetryAttempts: 2,
      inflightRetryDelayMs: 50,
    });

    const initialization = dynamicConfig.waitForInitialization();
    const assertion = expect(initialization).rejects.toThrow("Reached maximum inflight requests");
    await vi.advanceTimersByTimeAsync(250);
    await assertion;

    expect(hgetall).toHaveBeenCalledTimes(2);
    expect(timeouts).toHaveLength(1);
    expect(timeouts[0]).toBeGreaterThanOrEqual(50);
    expect(timeouts[0]).toBeLessThanOrEqual(250);
  });

  it("retries the atomic set-fields script and updates local state after recovery", async () => {
    const { client, invokeScript } = makeClient({
      reads: [[{ field: "name", value: "default" }]],
      writes: [new Error("Reached maximum inflight requests"), null],
    });
    const dynamicConfig = createDynamicConfig(client, {
      inflightRetryAttempts: 2,
      inflightRetryDelayMs: 1,
    });
    await dynamicConfig.waitForInitialization();

    const write = dynamicConfig.setField("name", "updated");
    await vi.advanceTimersByTimeAsync(5);
    await write;

    expect(invokeScript).toHaveBeenCalledTimes(2);
    expect(dynamicConfig.getFields()).toEqual({ name: "updated" });
  });

  it("does not update local fields when set-fields exhausts saturation retries", async () => {
    const { client, invokeScript } = makeClient({
      reads: [[{ field: "name", value: "default" }]],
      writes: [
        new Error("Reached maximum inflight requests"),
        new Error("Reached maximum inflight requests"),
      ],
    });
    const dynamicConfig = createDynamicConfig(client, {
      inflightRetryAttempts: 2,
      inflightRetryDelayMs: 1,
    });
    await dynamicConfig.waitForInitialization();

    const write = dynamicConfig.setField("name", "updated");
    const assertion = expect(write).rejects.toThrow("Reached maximum inflight requests");
    await vi.advanceTimersByTimeAsync(5);
    await assertion;

    expect(invokeScript).toHaveBeenCalledTimes(2);
    expect(dynamicConfig.getFields()).toEqual({ name: "default" });
  });

  it("immediately rethrows non-saturation storage errors", async () => {
    const error = new Error("Connection closed");
    const { client, hgetall } = makeClient({ reads: [error] });
    const dynamicConfig = createDynamicConfig(client, {
      inflightRetryAttempts: 3,
      inflightRetryDelayMs: 1,
    });

    await expect(dynamicConfig.waitForInitialization()).rejects.toThrow(error);
    expect(hgetall).toHaveBeenCalledTimes(1);
  });

  it("keeps the loaded fields and the refresh timer when the subscription fails", async () => {
    const error = new Error("Subscription failed");
    clients.ensureDynamicConfigValkeySubscriptionClient.mockRejectedValue(error);
    const { client, hgetall } = makeClient({
      reads: [[{ field: "name", value: "stored" }], [{ field: "name", value: "newer" }]],
    });
    const dynamicConfig = createDynamicConfig(client, { staleTtlSeconds: 10 });

    await expect(dynamicConfig.waitForInitialization()).rejects.toThrow(error);
    expect(dynamicConfig.getFields()).toEqual({ name: "stored" });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(hgetall).toHaveBeenCalledTimes(2);
    expect(dynamicConfig.getFields()).toEqual({ name: "newer" });
  });

  it("emits a warning when the error handler throws for a failed timer refresh", async () => {
    const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    const error = new Error("Connection closed");
    const handlerError = new Error("handler threw");
    const { client } = makeClient({ reads: [error, error] });
    const dynamicConfig = createDynamicConfig(client, { staleTtlSeconds: 10 });
    await expect(dynamicConfig.waitForInitialization()).rejects.toThrow(error);

    setValkeyErrorHandler(() => {
      throw handlerError;
    });
    try {
      await vi.advanceTimersByTimeAsync(10_000);
    } finally {
      setValkeyErrorHandler(() => {});
    }
    expect(warning).toHaveBeenCalledWith(
      expect.objectContaining({ errors: [error, handlerError], cause: handlerError }),
    );
  });

  it("resets the refresh timestamp after a saturated HGETALL is exhausted", async () => {
    const { client, hgetall } = makeClient({
      reads: [
        [{ field: "name", value: "default" }],
        new Error("Reached maximum inflight requests"),
        new Error("Reached maximum inflight requests"),
      ],
    });
    const dynamicConfig = createDynamicConfig(client, {
      staleTtlSeconds: 10,
      inflightRetryAttempts: 2,
      inflightRetryDelayMs: 1,
    });
    await dynamicConfig.waitForInitialization();
    const internal = dynamicConfig as unknown as { lastRefresh: number };
    internal.lastRefresh = Date.now() - 10_001;

    const refresh = dynamicConfig.refresh();
    const assertion = expect(refresh).rejects.toThrow("Reached maximum inflight requests");
    await vi.advanceTimersByTimeAsync(5);
    await assertion;

    expect(hgetall).toHaveBeenCalledTimes(3);
    expect(internal.lastRefresh).toBe(0);
  });

  it("keeps a newer successful edit when the earlier script response arrives last", async () => {
    const first = Promise.withResolvers<number>();
    const { client } = makeClient({ writes: [first.promise, 1, ["second"]] });
    const config = createDynamicConfig(client);

    await config.waitForInitialization();
    const pending = config.setFieldsIfUnchanged({ name: "default" }, { name: "first" });
    await config.setFieldsIfUnchanged({ name: "first" }, { name: "second" });
    first.resolve(1);
    await expect(pending).resolves.toEqual({ applied: true });
    expect(config.fields.get("name")).toBe("second");
  });

  it.each([
    ["default", "first"],
    ["second", "second"],
  ])("reconciles a delayed %s message against the primary", async (message, stored) => {
    const first = Promise.withResolvers<number>();
    const { client } = makeClient({ writes: [first.promise, [stored]] });
    const config = createDynamicConfig(client);
    await config.waitForInitialization();
    const pending = config.setFieldsIfUnchanged({ name: "default" }, { name: "first" });
    const handler = clients.addPubSubMessageHandler.mock.calls[0][0];
    handler({ channel: config.key + ":name", message });
    first.resolve(1);
    await expect(pending).resolves.toEqual({ applied: true });
    expect(config.fields.get("name")).toBe(stored);
  });

  it("uses commit order when saturation delays the first call", async () => {
    const { client } = makeClient({
      writes: [new Error("Reached maximum inflight requests"), 1, 1, ["last"]],
    });
    const config = createDynamicConfig(client, {
      inflightRetryAttempts: 2,
      inflightRetryDelayMs: 1,
    });
    await config.waitForInitialization();
    const pending = config.setFieldsIfUnchanged({ name: "middle" }, { name: "last" });
    await config.setFieldsIfUnchanged({ name: "default" }, { name: "middle" });
    await vi.advanceTimersByTimeAsync(5);
    await expect(pending).resolves.toEqual({ applied: true });
    expect(config.fields.get("name")).toBe("last");
  });

  it.each([[["second"]], [new Error("Connection closed")]])(
    "preserves a newer refresh with reconciliation result %s",
    async (result) => {
      const first = Promise.withResolvers<number>();
      const { client } = makeClient({
        reads: [[], [{ field: "name", value: "second" }]],
        writes: [first.promise, result],
      });
      const config = createDynamicConfig(client);
      await config.waitForInitialization();
      const pending = config.setFieldsIfUnchanged({ name: "default" }, { name: "first" });
      vi.setSystemTime(Date.now() + 61000);
      await config.refresh();
      expect(config.fields.get("name")).toBe("second");
      first.resolve(1);
      await pending;
      expect(config.fields.get("name")).toBe("second");
    },
  );

  it("reads again if a message overlaps reconciliation", async () => {
    const read = Promise.withResolvers<string[]>();
    const { client, invokeScript } = makeClient({ writes: [1, read.promise, ["newest"]] });
    const config = createDynamicConfig(client);
    await config.waitForInitialization();
    const handler = clients.addPubSubMessageHandler.mock.calls[0][0];
    const pending = config.setFieldsIfUnchanged({ name: "default" }, { name: "first" });
    handler({ channel: config.key + ":name", message: "default" });
    await vi.advanceTimersByTimeAsync(0);
    expect(invokeScript).toHaveBeenLastCalledWith(expect.anything(), {
      keys: [config.key],
      args: ["read", "name"],
    });
    handler({ channel: config.key + ":name", message: "newest" });
    read.resolve(["first"]);
    await pending;
    expect(config.fields.get("name")).toBe("newest");
  });

  it("preserves a message that arrives during the final reconciliation read", async () => {
    const first = Promise.withResolvers<string[]>();
    const second = Promise.withResolvers<string[]>();
    const { client, invokeScript } = makeClient({ writes: [1, first.promise, second.promise] });
    const config = createDynamicConfig(client);
    await config.waitForInitialization();
    const handler = clients.addPubSubMessageHandler.mock.calls[0][0];
    const pending = config.setFieldsIfUnchanged({ name: "default" }, { name: "first" });
    handler({ channel: config.key + ":name", message: "default" });
    await vi.advanceTimersByTimeAsync(0);
    handler({ channel: config.key + ":name", message: "second" });
    first.resolve(["first"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(invokeScript).toHaveBeenCalledTimes(3);
    handler({ channel: config.key + ":name", message: "third" });
    second.resolve(["second"]);
    await pending;
    expect(config.fields.get("name")).toBe("third");
  });

  it("keeps a committed result when the reconciliation read fails", async () => {
    const { client } = makeClient({ writes: [1, new Error("Connection closed")] });
    const config = createDynamicConfig(client);
    await config.waitForInitialization();
    const pending = config.setFieldsIfUnchanged({ name: "default" }, { name: "first" });
    clients.addPubSubMessageHandler.mock.calls[0][0]({
      channel: config.key + ":name",
      message: "default",
    });
    await expect(pending).resolves.toEqual({ applied: true });
    expect(config.fields.get("name")).toBe("first");
  });

  it("bounds encoding retries and returns the last snapshot without applying locally", async () => {
    const { client, invokeScript } = makeClient({ writes: [["1.0"], [null], ["1e0"]] });
    const config = new DynamicConfig({
      key: crypto.randomUUID(),
      client,
      fieldTypes: { count: "number" },
      defaultFields: { count: 1 },
    });
    await config.waitForInitialization();
    await expect(config.setFieldsIfUnchanged({ count: 1 }, { count: 2 })).resolves.toEqual({
      applied: false,
      current: { count: 1 },
    });
    expect(invokeScript.mock.calls.map((call) => call[1].args)).toEqual([
      ["1", "count", "1", "1", "count", "2"],
      ["1", "count", "1", "1.0", "count", "2"],
      ["1", "count", "0", "", "count", "2"],
    ]);
    expect(config.getFields()).toEqual({ count: 1 });
  });
});
