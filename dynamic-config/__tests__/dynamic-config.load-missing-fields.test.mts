import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { dynamicConfigValkeyClient } from "../../clients.mts";
import { DynamicConfig } from "../../dynamic-config.mts";
import type { DynamicConfigField } from "../../types.mts";
import {
  closeTestDynamicConfigContext,
  closeTestDynamicConfigs,
  createDynamicConfigTestKey,
} from "./dynamic-config.test-helper.mts";

type Load = (names: readonly string[]) => Promise<Record<string, DynamicConfigField | null>>;

describe("dynamic-config.load-missing-fields", () => {
  afterEach(closeTestDynamicConfigs);
  afterAll(closeTestDynamicConfigContext);

  function createConfig(loadMissingFields: Load, key = createDynamicConfigTestKey()) {
    return new DynamicConfig({
      key,
      fieldTypes: { enabled: "boolean", limit: "number" },
      defaultFields: { enabled: false, limit: 1 },
      loadMissingFields,
    });
  }

  async function refreshNow(config: DynamicConfig) {
    (config as unknown as { lastRefresh: number }).lastRefresh = 0;
    await config.refresh();
  }

  async function readHash(config: DynamicConfig) {
    const entries = await dynamicConfigValkeyClient.hgetall(config.key);
    const hash = Object.fromEntries(
      entries.map(({ field, value }) => [String(field), String(value)]),
    );
    delete hash.__generation; // Neither a value nor a marker.
    return hash;
  }

  it("restores saved values and uses the default for the rest", async () => {
    const load = vi.fn<Load>(async () => ({ limit: 7 }));
    const config = createConfig(load);
    await config.waitForInitialization();

    expect(load.mock.calls).toEqual([[["enabled", "limit"]]]);
    expect(config.getFields()).toEqual({ enabled: false, limit: 7 });
    expect(await readHash(config)).toEqual({
      limit: "7",
      "__no-saved-value:enabled": "boolean",
    });
  });

  it("uses the default for a saved value of null", async () => {
    const config = createConfig(async () => ({ enabled: null, limit: null }));
    await config.waitForInitialization();

    expect(config.getFields()).toEqual({ enabled: false, limit: 1 });
    expect(await readHash(config)).toEqual({
      "__no-saved-value:enabled": "boolean",
      "__no-saved-value:limit": "number",
    });
  });

  it("asks only for the fields that Valkey lacks", async () => {
    const key = createDynamicConfigTestKey();
    await dynamicConfigValkeyClient.hset(`dynamic-config:${key}`, { limit: "3" });
    const load = vi.fn<Load>(async () => ({ enabled: true }));
    const config = createConfig(load, key);
    await config.waitForInitialization();
    await refreshNow(config);

    expect(load.mock.calls).toEqual([[["enabled"]]]);
    expect(config.getFields()).toEqual({ enabled: true, limit: 3 });
  });

  it("restores saved values on refresh after Valkey loses the hash", async () => {
    const config = createConfig(async () => ({ enabled: true, limit: 7 }));
    await config.waitForInitialization();
    await dynamicConfigValkeyClient.del([config.key]);
    await refreshNow(config);

    expect(config.getFields()).toEqual({ enabled: true, limit: 7 });
    expect(await readHash(config)).toEqual({ enabled: "1", limit: "7" });
  });

  it("publishes restored values to other instances", async () => {
    const key = createDynamicConfigTestKey();
    const saved = { enabled: true, limit: 7 };
    const config = createConfig(async () => saved, key);
    const other = createConfig(async () => saved, key);
    await Promise.all([config.waitForInitialization(), other.waitForInitialization()]);
    saved.limit = 8;
    await dynamicConfigValkeyClient.del([config.key]);
    await refreshNow(config);

    await vi.waitFor(() => expect(other.getFields()).toEqual({ enabled: true, limit: 8 }));
  });

  it("keeps a value that another writer sets while it loads", async () => {
    const key = createDynamicConfigTestKey();
    const config = createConfig(async () => {
      await dynamicConfigValkeyClient.hset(`dynamic-config:${key}`, { limit: "9" });
      return { limit: 7 };
    }, key);
    await config.waitForInitialization();

    expect(config.getFields()).toEqual({ enabled: false, limit: 9 });
    expect(await readHash(config)).toEqual({
      limit: "9",
      "__no-saved-value:enabled": "boolean",
    });
  });

  it("writes nothing and keeps local values when a refresh cannot load", async () => {
    const load = vi.fn<Load>(async () => ({ limit: 7 }));
    const config = createConfig(load);
    await config.waitForInitialization();
    await dynamicConfigValkeyClient.del([config.key]);
    load.mockRejectedValueOnce(new Error("database is down"));

    await expect(refreshNow(config)).rejects.toThrow("database is down");
    expect(config.getFields()).toEqual({ enabled: false, limit: 7 });
    expect(await readHash(config)).toEqual({});
  });

  it("rejects initialization for a saved value of the wrong type", async () => {
    const config = createConfig(async () => ({ limit: "many" }));

    await expect(config.waitForInitialization()).rejects.toThrow(
      "Invalid number field value: many",
    );
    expect(await readHash(config)).toEqual({});
  });
});
