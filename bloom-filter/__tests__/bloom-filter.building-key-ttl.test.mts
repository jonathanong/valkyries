import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ValkeyBloomFilter } from "../../bloom-filter.mts";
import { cacheValkeyClient } from "../../clients.mts";

const options = { capacity: 1_000, errorRate: 0.001 };

describe("building key expiry", () => {
  let filter: ValkeyBloomFilter;

  beforeEach(() => {
    filter = new ValkeyBloomFilter({
      ...options,
      name: `test-ttl-${crypto.randomUUID()}`,
      buildingKeyTtlSeconds: 500,
    });
  });

  afterEach(async () => {
    await filter.delete();
  });

  it("expires the building key but not the live key it becomes", async () => {
    let buildingTtl: number | undefined;
    await filter.rebuildFromStream(
      (async function* () {
        yield ["first"];
        buildingTtl = await cacheValkeyClient.ttl(filter.getBuildingKey());
        yield ["second"];
      })(),
    );

    expect(buildingTtl).toBeGreaterThan(490);
    expect(buildingTtl).toBeLessThanOrEqual(500);
    expect(await cacheValkeyClient.ttl(filter.getKey())).toBe(-1);
    expect(await filter.mexists(["first", "second"])).toEqual([true, true]);
  });

  it("fails and keeps the live filter when the building key disappears between batches", async () => {
    await filter.rebuild(["existing"]);

    await expect(
      filter.rebuildFromStream(
        (async function* () {
          yield ["first"];
          await cacheValkeyClient.unlink([filter.getBuildingKey()]);
          yield ["second"];
        })(),
      ),
    ).rejects.toThrow("not found");

    expect(await cacheValkeyClient.exists([filter.getBuildingKey()])).toBe(0);
    expect(await filter.exists("existing")).toBe(true);
  });

  it("fails and keeps the live filter when the building key disappears before the rename", async () => {
    await filter.rebuild(["existing"]);

    await expect(
      filter.rebuildFromStream(
        (async function* () {
          yield ["first"];
          await cacheValkeyClient.unlink([filter.getBuildingKey()]);
        })(),
      ),
    ).rejects.toThrow("no such key");

    expect(await filter.exists("existing")).toBe(true);
  });

  it.each([0, -1, 1.5, Number.NaN])("rejects a TTL of %s", (buildingKeyTtlSeconds) => {
    expect(
      () => new ValkeyBloomFilter({ ...options, name: "invalid", buildingKeyTtlSeconds }),
    ).toThrow("buildingKeyTtlSeconds must be a positive integer");
  });
});
