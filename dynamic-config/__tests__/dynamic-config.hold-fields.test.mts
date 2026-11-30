import { DynamicConfig } from "../../dynamic-config.mts";
import {
  closeTestDynamicConfigs,
  closeTestDynamicConfigContext,
  createDynamicConfigTestKey,
} from "./dynamic-config.test-helper.mts";
import { it, expect, afterEach, afterAll, describe, vi } from "vitest";
import { dynamicConfigValkeyClient } from "../../clients.mts";

describe("dynamic-config.hold-fields", () => {
  afterEach(closeTestDynamicConfigs);
  afterAll(closeTestDynamicConfigContext);

  function createConfig(key = createDynamicConfigTestKey()) {
    return new DynamicConfig({
      key,
      // Long enough that the background timer never refreshes during a test;
      // forceRefresh() bypasses the stale check instead.
      staleTtlSeconds: 60,
      fieldTypes: { batch_size: "number", label: "string" },
      defaultFields: { batch_size: 10, label: "default" },
    });
  }

  async function forceRefresh(config: DynamicConfig) {
    (config as unknown as { lastRefresh: number }).lastRefresh = 0;
    await config.refresh();
  }

  it("keeps a held field across refresh while other fields refresh", async () => {
    const key = createDynamicConfigTestKey();
    const config = createConfig(key);
    await config.waitForInitialization();

    const release = config.holdFields(["batch_size"]);
    config.fields.set("batch_size", 99);
    await dynamicConfigValkeyClient.hset(`dynamic-config:${key}`, {
      batch_size: "50",
      label: "stored",
    });

    await forceRefresh(config);

    expect(config.getFields()).toEqual({ batch_size: 99, label: "stored" });

    release();
    await forceRefresh(config);

    expect(config.getFields().batch_size).toBe(50);
  });

  it("restores the default on refresh after release when nothing is stored", async () => {
    const key = createDynamicConfigTestKey();
    const config = createConfig(key);
    await config.waitForInitialization();
    await dynamicConfigValkeyClient.hdel(`dynamic-config:${key}`, ["batch_size"]);

    const release = config.holdFields(["batch_size"]);
    config.fields.set("batch_size", 99);
    await forceRefresh(config);
    expect(config.getFields().batch_size).toBe(99);

    release();
    await forceRefresh(config);
    expect(config.getFields().batch_size).toBe(10);
  });

  it("keeps a held field when another instance publishes it", async () => {
    const key = createDynamicConfigTestKey();
    const config = createConfig(key);
    const publisher = createConfig(key);
    await Promise.all([config.waitForInitialization(), publisher.waitForInitialization()]);

    const release = config.holdFields(["batch_size"]);
    config.fields.set("batch_size", 99);

    // The script publishes in argument order, so `label` arriving means `batch_size` already did.
    await publisher.setFields({ batch_size: 50, label: "published" });
    await vi.waitFor(() => expect(config.getFields().label).toBe("published"));

    expect(config.getFields().batch_size).toBe(99);
    release();
  });

  it("does not let a refresh in flight overwrite a value published during the hold", async () => {
    const key = createDynamicConfigTestKey();
    const config = createConfig(key);
    await config.waitForInitialization();
    const internals = config as unknown as {
      getFieldsMap: () => Promise<Record<string, { field: unknown; value: unknown }>>;
      handlePubSubMessage: (msg: { channel: string; message: string }) => void;
    };

    const release = config.holdFields(["label"]);
    config.fields.set("label", "override");
    const originalGetFieldsMap = internals.getFieldsMap;
    // Between the refresh's read and its apply: another instance stores and publishes a newer
    // value, then the test releases the hold.
    internals.getFieldsMap = async () => {
      const fieldsMap = await originalGetFieldsMap.call(config);
      await dynamicConfigValkeyClient.hset(`dynamic-config:${key}`, { label: "published" });
      internals.handlePubSubMessage({
        channel: `dynamic-config:${key}:label`,
        message: "published",
      });
      release();
      return fieldsMap;
    };

    await forceRefresh(config);

    // The refresh read "default" before the publish, so it must not apply that stale value.
    expect(config.getFields().label).toBe("override");

    internals.getFieldsMap = originalGetFieldsMap;
    await forceRefresh(config);
    expect(config.getFields().label).toBe("published");
  });

  it("stacks holds until every hold is released", async () => {
    const key = createDynamicConfigTestKey();
    const config = createConfig(key);
    await config.waitForInitialization();
    await dynamicConfigValkeyClient.hset(`dynamic-config:${key}`, { batch_size: "50" });

    const releaseFirst = config.holdFields(["batch_size"]);
    const releaseSecond = config.holdFields(["batch_size", "label"]);
    config.fields.set("batch_size", 99);

    releaseFirst();
    releaseFirst(); // A second call to the same release is a no-op.
    await forceRefresh(config);
    expect(config.getFields().batch_size).toBe(99);

    releaseSecond();
    await forceRefresh(config);
    expect(config.getFields().batch_size).toBe(50);
  });

  it("keeps a value set on a held field before initialization finishes", async () => {
    const config = createConfig();
    const release = config.holdFields(["batch_size", "label"]);
    config.fields.set("batch_size", 99);
    config.fields.set("unheld", "stale");

    await config.waitForInitialization();

    // A held field with no local value still gets its stored or default value.
    expect(config.getFields()).toEqual({ batch_size: 99, label: "default" });
    release();
  });

  it("rejects unknown field names without holding any", async () => {
    const config = createConfig();
    await config.waitForInitialization();

    expect(() => config.holdFields(["batch_size", "missing"])).toThrow("Unknown field: missing");
    expect(() => config.holdFields(["batch_size", "toString"])).toThrow("Unknown field: toString");

    config.fields.set("batch_size", 99);
    await forceRefresh(config);
    expect(config.getFields().batch_size).toBe(10);
  });
});
