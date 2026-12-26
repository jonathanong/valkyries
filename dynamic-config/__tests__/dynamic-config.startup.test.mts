import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { dynamicConfigValkeyClient } from "../../clients.mts";
import { DynamicConfig } from "../../dynamic-config.mts";
import type { DynamicConfigField, DynamicConfigOptions } from "../../types.mts";
import {
  closeTestDynamicConfigContext,
  closeTestDynamicConfigs,
  createDynamicConfigTestKey,
} from "./dynamic-config.test-helper.mts";

type Load = (names: readonly string[]) => Promise<Record<string, DynamicConfigField | null>>;

function createConfig(options: Partial<DynamicConfigOptions> = {}) {
  return new DynamicConfig({
    key: createDynamicConfigTestKey(),
    fieldTypes: { enabled: "boolean", limit: "number" },
    defaultFields: { enabled: false, limit: 1 },
    ...options,
  });
}

describe("dynamic-config.startup", () => {
  afterEach(closeTestDynamicConfigs);
  afterAll(closeTestDynamicConfigContext);

  it("loads again on the refresh timer after the first load fails", async () => {
    const load = vi.fn<Load>(async () => ({ limit: 7 }));
    load.mockRejectedValueOnce(new Error("database is down"));
    const config = createConfig({ staleTtlSeconds: 1, loadMissingFields: load });
    await expect(config.waitForInitialization()).rejects.toThrow("database is down");

    await vi.waitFor(() => expect(config.getFields()).toEqual({ enabled: false, limit: 7 }), 5000);
  });

  it("receives updates from other instances after the first load fails", async () => {
    const key = createDynamicConfigTestKey();
    const writer = createConfig({ key });
    await writer.waitForInitialization();
    const config = createConfig({
      key,
      loadMissingFields: async () => {
        throw new Error("database is down");
      },
    });
    await expect(config.waitForInitialization()).rejects.toThrow("database is down");
    await writer.setFields({ limit: 9 });

    await vi.waitFor(() => expect(config.getFields()).toEqual({ limit: 9 }));
  });

  it("starts no refresh timer when it is closed during the first load", async () => {
    const config = createConfig({
      loadMissingFields: async () => {
        await config.close();
        return {};
      },
    });
    const createRefreshTimer = vi.spyOn(config, "createRefreshTimer");
    await config.waitForInitialization();

    expect(createRefreshTimer).not.toHaveBeenCalled();
  });

  // The hash has `limit` but not `enabled`, so the loader runs after the snapshot has been read.
  it.each([
    ["this instance", false],
    ["another instance", true],
  ])("keeps a value that %s writes during the first load", async (_, remote) => {
    const key = createDynamicConfigTestKey();
    await dynamicConfigValkeyClient.hset(`dynamic-config:${key}`, { limit: "3" });
    const other = createConfig({ key });
    await other.waitForInitialization();
    const config: DynamicConfig = createConfig({
      key,
      loadMissingFields: async () => {
        await (remote ? other : config).setFields({ limit: 9 });
        await vi.waitFor(() => expect(config.getFields()).toEqual({ limit: 9 }));
        return {};
      },
    });
    await config.waitForInitialization();

    expect(config.getFields()).toEqual({ enabled: false, limit: 9 });
  });

  it("keeps a local write during a refresh when no message arrives", async () => {
    const key = createDynamicConfigTestKey();
    await dynamicConfigValkeyClient.hset(`dynamic-config:${key}`, { limit: "3" });
    const load = vi.fn<Load>(async () => ({ enabled: true }));
    const config = createConfig({ key, loadMissingFields: load });
    await config.waitForInitialization();
    config.unsubscribe();
    await dynamicConfigValkeyClient.hdel(config.key, ["enabled"]);
    load.mockImplementationOnce(async () => {
      await config.setFields({ limit: 9 });
      return {};
    });
    (config as unknown as { lastRefresh: number }).lastRefresh = 0;
    await config.refresh();

    expect(config.getFields()).toEqual({ enabled: false, limit: 9 });
  });

  it("rejects an unknown field type", async () => {
    const config = createConfig({ fieldTypes: { limit: "date" as never } });

    await expect(config.waitForInitialization()).rejects.toThrow(
      "Field limit has an unknown type: date",
    );
  });
});
