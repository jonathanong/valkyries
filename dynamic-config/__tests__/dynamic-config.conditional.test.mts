import { afterAll, afterEach, expect, it, vi } from "vitest";
import type { PubSubMsg } from "@valkey/valkey-glide";
import {
  addPubSubMessageHandler,
  dynamicConfigValkeyClient as client,
  removePubSubMessageHandler,
} from "../../clients.mts";
import { DynamicConfig } from "../../dynamic-config.mts";
import {
  closeTestDynamicConfigs,
  closeTestDynamicConfigContext,
  createDynamicConfigTestKey,
} from "./dynamic-config.test-helper.mts";

afterEach(closeTestDynamicConfigs);
afterAll(closeTestDynamicConfigContext);

async function createConfig() {
  const config = new DynamicConfig({
    key: createDynamicConfigTestKey(),
    fieldTypes: { count: "number", enabled: "boolean", label: "string" },
    defaultFields: { count: 0, enabled: false, label: "1" },
  });
  await config.waitForInitialization();
  config.unsubscribe();
  return config;
}

it("returns the compared snapshot without writing or publishing, then publishes each applied field", async () => {
  const config = await createConfig();
  await client.hset(config.key, { count: "1.0", enabled: " TrUE " });
  const messages: string[] = [];
  function record(msg: PubSubMsg) {
    const channel = msg.channel.toString();
    if (channel.startsWith(config.key + ":"))
      messages.push(channel.slice(config.key.length + 1) + "=" + msg.message.toString());
  }
  addPubSubMessageHandler(record);
  try {
    const current = { count: 1, enabled: true, label: "1" };
    const fields = { count: "2", enabled: 0 };
    await expect(
      config.setFieldsIfUnchanged(
        { label: "1.0", count: 1, enabled: true },
        { count: 3, enabled: false },
      ),
    ).resolves.toEqual({ applied: false, current });
    expect(config.getFields()).toEqual(config.defaultFields);
    expect(await client.hmget(config.key, ["count", "enabled"])).toEqual(["1.0", " TrUE "]);

    // This successful write also drains any earlier messages on the same subscription.
    await expect(
      config.setFieldsIfUnchanged({ count: "1", enabled: "true" }, fields),
    ).resolves.toEqual({ applied: true });
    expect(config.getFields()).toEqual({ count: 2, enabled: false, label: "1" });
    expect(await client.hmget(config.key, ["count", "enabled"])).toEqual(["2", "0"]);
    await vi.waitFor(() => expect(messages).toEqual(["count=2", "enabled=0"]));
  } finally {
    removePubSubMessageHandler(record);
  }
});

it.each(["0b101", "0o5", "\u00a05.0\ufeff"])(
  "matches stored %s by numeric value",
  async (count) => {
    const config = await createConfig();
    await client.hset(config.key, { count, enabled: " FALSE " });
    await expect(
      config.setFieldsIfUnchanged({ count: 5, enabled: false }, { count: 6 }),
    ).resolves.toEqual({ applied: true });
  },
);

it("compares missing fields as defaults without filling them in", async () => {
  const config = await createConfig();
  await client.hdel(config.key, ["enabled"]);
  await expect(config.setFieldsIfUnchanged({ enabled: true }, { count: 2 })).resolves.toEqual({
    applied: false,
    current: { enabled: false },
  });
  await expect(config.setFieldsIfUnchanged({ enabled: false }, { count: 2 })).resolves.toEqual({
    applied: true,
  });
  expect(await client.hmget(config.key, ["enabled", "count"])).toEqual([null, "2"]);
});

it("applies exactly one concurrent edit and reports the winner to the other writer", async () => {
  const config = await createConfig();
  const results = await Promise.all(
    [1, 2].map((count) => config.setFieldsIfUnchanged({ count: 0 }, { count })),
  );
  const winner = results.findIndex((result) => result.applied);
  expect(winner).toBeGreaterThanOrEqual(0);
  expect(results[1 - winner]).toEqual({ applied: false, current: { count: winner + 1 } });
  expect(await client.hget(config.key, "count")).toBe(String(winner + 1));
});

it("rejects empty, unknown and invalid inputs on either side", async () => {
  const config = await createConfig();
  const cases: Record<string, string | number>[] = [
    {},
    { unknown: 1 },
    { count: Infinity },
    { enabled: "maybe" },
  ];
  for (const invalid of cases) {
    await expect(config.setFieldsIfUnchanged(invalid, { count: 1 })).rejects.toThrow();
    await expect(config.setFieldsIfUnchanged({ count: 0 }, invalid)).rejects.toThrow();
  }
  expect(await client.hget(config.key, "count")).toBeNull();
  expect(config.fields.get("count")).toBe(0);
});

it.each(["0b1" + "0".repeat(65), "0o4" + "0".repeat(21)])(
  "compares large %s without integer saturation",
  async (count) => {
    const config = await createConfig();
    await client.hset(config.key, { count });
    await expect(config.setFieldsIfUnchanged({ count: 2 ** 64 }, { count: 7 })).resolves.toEqual({
      applied: false,
      current: { count: 2 ** 65 },
    });
    await expect(config.setFieldsIfUnchanged({ count: 2 ** 65 }, { count: 7 })).resolves.toEqual({
      applied: true,
    });
  },
);

it.each([
  ["-0x10", -16],
  ["0x1p2", 4],
] as const)("rejects invalid stored number %s before writing", async (count, expected) => {
  const config = await createConfig();
  await client.hset(config.key, { count });
  await expect(config.setFieldsIfUnchanged({ count: expected }, { count: 7 })).rejects.toThrow(
    "Invalid number",
  );
  expect(await client.hget(config.key, "count")).toBe(count);
});

it("distinguishes missing fields from stored empty strings on retry", async () => {
  const config = await createConfig();
  await client.hdel(config.key, ["enabled"]);
  await client.hset(config.key, { label: "", count: "0x10" });
  await expect(
    config.setFieldsIfUnchanged({ enabled: false, label: "", count: 16 }, { label: "updated" }),
  ).resolves.toEqual({ applied: true });
  expect(await client.hget(config.key, "label")).toBe("updated");
});
