import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { dynamicConfigValkeyClient as client } from "../../clients.mts";
import { DynamicConfig } from "../../dynamic-config.mts";
import type { DynamicConfigField, DynamicConfigFieldType } from "../../types.mts";
import {
  closeTestDynamicConfigContext,
  closeTestDynamicConfigs,
  createDynamicConfigTestKey,
} from "./dynamic-config.test-helper.mts";

type Saved = Record<string, DynamicConfigField | null>;
type Load = (names: readonly string[]) => Promise<Saved>;

const NO_SAVED_ENABLED = "__no-saved-value:enabled";
const NO_SAVED_LIMIT = "__no-saved-value:limit";

afterEach(closeTestDynamicConfigs);
afterAll(closeTestDynamicConfigContext);

function createConfig({
  key = createDynamicConfigTestKey(),
  load,
  fieldTypes = { enabled: "boolean", limit: "number" },
  defaultFields = { enabled: false, limit: 1 },
}: {
  key?: string;
  load?: Load;
  fieldTypes?: Record<string, DynamicConfigFieldType>;
  defaultFields?: Record<string, DynamicConfigField>;
} = {}) {
  return new DynamicConfig({
    key,
    fieldTypes,
    defaultFields,
    ...(load && { loadMissingFields: load }),
  });
}

async function refreshNow(config: DynamicConfig) {
  (config as unknown as { lastRefresh: number }).lastRefresh = 0;
  await config.refresh();
}

async function readHash(config: DynamicConfig) {
  const entries = await client.hgetall(config.key);
  const hash = Object.fromEntries(
    entries.map(({ field, value }) => [String(field), String(value)]),
  );
  delete hash.__generation; // Neither a value nor a marker.
  return hash;
}

describe("dynamic-config without a loader", () => {
  it("stores no defaults, at startup or on refresh", async () => {
    const config = createConfig();
    await config.waitForInitialization();
    await refreshNow(config);

    expect(config.getFields()).toEqual({ enabled: false, limit: 1 });
    expect(await readHash(config)).toEqual({});
  });

  it("applies a changed default to an existing hash", async () => {
    const key = createDynamicConfigTestKey();
    const before = createConfig({ key });
    await before.waitForInitialization();
    await before.setFields({ enabled: true });
    await before.close();

    const after = createConfig({ key, defaultFields: { enabled: false, limit: 5 } });
    await after.waitForInitialization();

    expect(after.getFields()).toEqual({ enabled: true, limit: 5 });
  });
});

describe("dynamic-config loader without stored defaults", () => {
  it("applies a changed default to a filled hash", async () => {
    const key = createDynamicConfigTestKey();
    const load = vi.fn<Load>(async () => ({ enabled: true }));
    const before = createConfig({ key, load });
    await before.waitForInitialization();
    await before.close();

    const after = createConfig({ key, load, defaultFields: { enabled: false, limit: 5 } });
    await after.waitForInitialization();

    expect(after.getFields()).toEqual({ enabled: true, limit: 5 });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("stores only saved values and marks the fields that have none", async () => {
    const config = createConfig({ load: async () => ({ limit: 7, enabled: null }) });
    await config.waitForInitialization();

    expect(config.getFields()).toEqual({ enabled: false, limit: 7 });
    expect(await readHash(config)).toEqual({ limit: "7", [NO_SAVED_ENABLED]: "boolean" });
  });

  it("loads once while the markers exist, in every instance", async () => {
    const key = createDynamicConfigTestKey();
    const load = vi.fn<Load>(async () => ({}));
    const first = createConfig({ key, load });
    await first.waitForInitialization();
    await refreshNow(first);
    const second = createConfig({ key, load });
    await second.waitForInitialization();
    await refreshNow(second);

    expect(load).toHaveBeenCalledTimes(1);
    expect(second.getFields()).toEqual({ enabled: false, limit: 1 });
    expect(await readHash(first)).toEqual({
      [NO_SAVED_ENABLED]: "boolean",
      [NO_SAVED_LIMIT]: "number",
    });
  });

  it("loads again after the hash is cleared", async () => {
    const saved: Saved = {};
    const load = vi.fn<Load>(async () => saved);
    const config = createConfig({ load });
    await config.waitForInitialization();
    saved.limit = 7;
    await client.del([config.key]);
    await refreshNow(config);

    expect(load).toHaveBeenCalledTimes(2);
    expect(config.getFields()).toEqual({ enabled: false, limit: 7 });
    expect(await readHash(config)).toEqual({ limit: "7", [NO_SAVED_ENABLED]: "boolean" });
  });

  it("leaves no marker after a failed load and loads on the next refresh", async () => {
    const load = vi.fn<Load>(async () => ({}));
    load.mockRejectedValueOnce(new Error("database is down"));
    const config = createConfig({ load });
    await expect(config.waitForInitialization()).rejects.toThrow("database is down");
    expect(await readHash(config)).toEqual({});

    await refreshNow(config);

    expect(load).toHaveBeenCalledTimes(2);
    expect(await readHash(config)).toEqual({
      [NO_SAVED_ENABLED]: "boolean",
      [NO_SAVED_LIMIT]: "number",
    });
  });

  it("leaves no marker when one saved value is invalid", async () => {
    const config = createConfig({ load: async () => ({ limit: "many" }) });

    await expect(config.waitForInitialization()).rejects.toThrow("Invalid number field value");
    expect(await readHash(config)).toEqual({});
  });

  it.each([
    ["the empty load fills first", 0],
    ["the saved value fills first", 1],
  ])("keeps a saved value when two instances fill at once and %s", async (_, firstIndex) => {
    const key = createDynamicConfigTestKey();
    const results: Saved[] = [{}, { limit: 7 }];
    const releases: (() => void)[] = [];
    const configs = results.map((result, i) =>
      createConfig({
        key,
        load: () => new Promise((resolve) => (releases[i] = () => resolve(result))),
      }),
    );
    // Both have read the empty hash once both loaders run.
    await vi.waitFor(() => expect(Object.keys(releases)).toHaveLength(2));
    for (const i of [firstIndex, 1 - firstIndex]) {
      releases[i]();
      await configs[i].waitForInitialization();
    }

    expect(await readHash(configs[0])).toEqual({ limit: "7", [NO_SAVED_ENABLED]: "boolean" });
    for (const config of configs) {
      await refreshNow(config);
      expect(config.getFields()).toEqual({ enabled: false, limit: 7 });
    }
  });

  it("keeps a value that setFields writes during a fill, without marking it", async () => {
    const key = createDynamicConfigTestKey();
    const writer = createConfig({ key });
    await writer.waitForInitialization();
    const config = createConfig({
      key,
      load: async () => {
        await writer.setFields({ limit: 9 });
        return {};
      },
    });
    await config.waitForInitialization();

    expect(config.getFields()).toEqual({ enabled: false, limit: 9 });
    expect(await readHash(config)).toEqual({ limit: "9", [NO_SAVED_ENABLED]: "boolean" });
  });

  it.each([
    ["setFields", (config: DynamicConfig) => config.setFields({ limit: 3 })],
    [
      "setFieldsIfUnchanged",
      (config: DynamicConfig) => config.setFieldsIfUnchanged({ limit: 1 }, { limit: 3 }),
    ],
  ])("removes the marker of a field that %s writes", async (_, write) => {
    const saved: Saved = {};
    const config = createConfig({ load: async () => saved });
    await config.waitForInitialization();
    await write(config);
    expect(await readHash(config)).toEqual({ limit: "3", [NO_SAVED_ENABLED]: "boolean" });

    saved.limit = 3;
    await client.hdel(config.key, ["limit"]);
    await refreshNow(config);

    expect(config.getFields()).toEqual({ enabled: false, limit: 3 });
  });

  it.each<[string, Saved]>([
    ["no saved value", {}],
    ["an older saved value", { limit: 7 }],
  ])(
    "stores nothing from a load that read %s before a save and a hash clear",
    async (_, staleResult) => {
      const key = createDynamicConfigTestKey();
      const writer = createConfig({ key });
      await writer.waitForInitialization();
      const saved: Saved = {};
      const load = vi.fn<Load>(async () => saved);
      load.mockImplementationOnce(async () => {
        saved.limit = 9;
        await writer.setFields({ limit: 9 });
        await client.del([writer.key]);
        return staleResult;
      });
      const config = createConfig({ key, load });
      await config.waitForInitialization();
      expect(await readHash(config)).toEqual({});

      await refreshNow(config);
      expect(config.getFields()).toEqual({ enabled: false, limit: 9 });
    },
  );

  it("asks for a field that a deploy adds while markers exist", async () => {
    const key = createDynamicConfigTestKey();
    const load = vi.fn<Load>(async (names): Promise<Saved> =>
      names.includes("name") ? { name: "saved" } : {},
    );
    const older = createConfig({ key, load });
    await older.waitForInitialization();
    const newer = createConfig({
      key,
      load,
      fieldTypes: { enabled: "boolean", limit: "number", name: "string" },
      defaultFields: { enabled: false, limit: 1, name: "default" },
    });
    await newer.waitForInitialization();

    expect(load.mock.calls).toEqual([[["enabled", "limit"]], [["name"]]]);
    expect(newer.getFields()).toEqual({ enabled: false, limit: 1, name: "saved" });
  });

  it("asks again for a field whose type a deploy changes", async () => {
    const key = createDynamicConfigTestKey();
    const older = createConfig({ key, load: async () => ({}) });
    await older.waitForInitialization();
    const load = vi.fn<Load>(async () => ({ limit: "ten" }));
    const newer = createConfig({
      key,
      load,
      fieldTypes: { enabled: "boolean", limit: "string" },
      defaultFields: { enabled: false, limit: "one" },
    });
    await newer.waitForInitialization();

    expect(load.mock.calls).toEqual([[["limit"]]]);
    expect(newer.getFields()).toEqual({ enabled: false, limit: "ten" });
  });

  it.each([NO_SAVED_LIMIT, "__generation"])("rejects a declared field named %s", async (name) => {
    const config = createConfig({
      fieldTypes: { [name]: "string" },
      defaultFields: { [name]: "" },
    });

    await expect(config.waitForInitialization()).rejects.toThrow("is reserved");
  });
});
