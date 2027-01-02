import { rateLimiterValkeyClient } from "../../clients.mts";

/** Moves every entry of each key into the past, as if `ms` had gone by since it was added. */
export async function ageEntries(keys: string[], ms: number): Promise<void> {
  for (const key of keys) {
    const members = await rateLimiterValkeyClient.zrange(key, { start: 0, end: -1 });
    for (const member of members) await rateLimiterValkeyClient.zincrby(key, -ms, member);
  }
}
