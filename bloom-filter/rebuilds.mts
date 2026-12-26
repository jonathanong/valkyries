import { emitValkeyEvent } from "../events.mts";
import { handleValkeyError } from "../errors.mts";
import { retrySaturationError } from "../retry.mts";
import { chunkItems, concurrentSlices } from "./batching.mts";
import {
  bloomFilterEnsureExistsScript,
  bloomFilterPublishBuildingScript,
  bloomFilterReserveScript,
} from "./scripts.mts";
import type { BloomFilterState } from "./types.mts";

export async function rebuild(state: BloomFilterState, items: string[]): Promise<void> {
  const { batchSize } = state;
  await rebuildFromStream(
    state,
    (async function* () {
      for (let i = 0; i < items.length; i += batchSize) {
        yield items.slice(i, i + batchSize);
      }
    })(),
  );
}

async function processBatch(state: BloomFilterState, batch: string[]): Promise<void> {
  // ⚡ Bolt Optimization:
  // What: Concurrent BF.INSERT chunk processing
  // Why: Chunks are commutative. Sending them concurrently reduces wall-clock latency via pipelining/overlap.
  // Impact: Performance improvement proportional to batch size by fanning out chunked additions.
  const chunks = Array.from(chunkItems(batch, state.batchSize));
  const results: boolean[] = Array.from({ length: chunks.length }, () => false);
  let firstError: unknown;

  // We process chunks with a fixed concurrency limit to avoid overloading the client/network.
  // We must also wait for all in-flight commands in a concurrent set to settle before
  // potentially cleaning up or throwing, ensuring no "late" writes recreate the buildingKey.
  for (const { start, slice } of concurrentSlices(chunks, state.concurrencyLimit)) {
    const settled = await Promise.allSettled(
      slice.map((chunk) =>
        retrySaturationError(
          // NOCREATE: if the building key expired or another rebuild took it, BF.MADD would create a
          // partial filter that the final rename would publish.
          () =>
            state.client.customCommand([
              "BF.INSERT",
              state.buildingKey,
              "NOCREATE",
              "ITEMS",
              ...chunk,
            ]),
          { attempts: state.inflightRetryAttempts, delayMs: state.inflightRetryDelayMs },
        ),
      ),
    );

    for (let j = 0; j < settled.length; j++) {
      const res = settled[j];
      if (res.status === "fulfilled") {
        results[start + j] = true;
      } else if (firstError === undefined) {
        firstError = res.reason;
      }
    }

    // Emit events for this concurrent slice in order before moving to the next slice
    // or throwing an error, maintaining sequential event ordering for consumers.
    for (let j = 0; j < settled.length; j++) {
      if (results[start + j]) {
        emitValkeyEvent("bloom-filter:add", { name: state.name, items: slice[j] });
      }
    }

    if (firstError !== undefined) break;
  }

  if (firstError !== undefined) throw firstError;
}

export async function rebuildFromStream(
  state: BloomFilterState,
  batches: AsyncIterable<string[]>,
  capacityOverride?: number,
): Promise<void> {
  const capacityToUse = capacityOverride ?? state.capacity;
  await retrySaturationError(
    () =>
      state.client.invokeScript(bloomFilterReserveScript, {
        keys: [state.buildingKey],
        args: [
          state.errorRate.toString(),
          capacityToUse.toString(),
          state.expansionRate.toString(),
          state.buildingKeyTtlSeconds.toString(),
        ],
      }),
    { attempts: state.inflightRetryAttempts, delayMs: state.inflightRetryDelayMs },
  );
  try {
    for await (const batch of batches) {
      await processBatch(state, batch);
    }
    await retrySaturationError(
      () =>
        state.client.invokeScript(bloomFilterPublishBuildingScript, {
          keys: [state.buildingKey, state.liveKey],
        }),
      { attempts: state.inflightRetryAttempts, delayMs: state.inflightRetryDelayMs },
    );
  } catch (error) {
    await cleanupBuildingKey(state);
    throw error;
  }
}

export async function deleteBloomFilter(state: BloomFilterState): Promise<void> {
  await retrySaturationError(() => state.client.unlink([state.liveKey, state.buildingKey]), {
    attempts: state.inflightRetryAttempts,
    delayMs: state.inflightRetryDelayMs,
  });
}

export async function deleteWithAdditionalKeys(
  state: BloomFilterState,
  additionalKeys: string[],
): Promise<void> {
  await retrySaturationError(
    () => state.client.unlink([state.liveKey, state.buildingKey, ...additionalKeys]),
    { attempts: state.inflightRetryAttempts, delayMs: state.inflightRetryDelayMs },
  );
}

export async function keyExists(state: BloomFilterState): Promise<boolean> {
  const result = await retrySaturationError(
    () => state.client.customCommand(["EXISTS", state.liveKey]),
    { attempts: state.inflightRetryAttempts, delayMs: state.inflightRetryDelayMs },
  );
  return result === 1 || result === 1n;
}

export async function isReady(state: BloomFilterState, readyKey: string): Promise<boolean> {
  const result = await retrySaturationError(
    () => state.client.customCommand(["EXISTS", readyKey, state.liveKey]),
    { attempts: state.inflightRetryAttempts, delayMs: state.inflightRetryDelayMs },
  );
  return result === 2 || result === 2n;
}

export async function ensureExists(state: BloomFilterState, capacity?: number): Promise<void> {
  const capacityToUse = capacity ?? state.capacity;
  await retrySaturationError(
    () =>
      state.client.invokeScript(bloomFilterEnsureExistsScript, {
        keys: [state.liveKey],
        args: [
          state.errorRate.toString(),
          capacityToUse.toString(),
          state.expansionRate.toString(),
        ],
      }),
    { attempts: state.inflightRetryAttempts, delayMs: state.inflightRetryDelayMs },
  );
}

async function cleanupBuildingKey(state: BloomFilterState): Promise<void> {
  try {
    await retrySaturationError(() => state.client.unlink([state.buildingKey]), {
      attempts: state.inflightRetryAttempts,
      delayMs: state.inflightRetryDelayMs,
    });
  } catch (cleanupError) {
    handleValkeyError(cleanupError as Error);
  }
}
