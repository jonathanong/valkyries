// Bun embeds these files in `bun build --compile` executables; Node reads them from disk instead.
import bloomFilterAdd from "./scripts/bloom-filter-add.lua" with { type: "text" };
import bloomFilterEnsureExists from "./scripts/bloom-filter-ensure-exists.lua" with { type: "text" };
import bloomFilterExistsIfReady from "./scripts/bloom-filter-exists-if-ready.lua" with { type: "text" };
import bloomFilterExists from "./scripts/bloom-filter-exists.lua" with { type: "text" };
import bloomFilterMexistsIfReady from "./scripts/bloom-filter-mexists-if-ready.lua" with { type: "text" };
import bloomFilterMexists from "./scripts/bloom-filter-mexists.lua" with { type: "text" };
import bloomFilterPublishBuilding from "./scripts/bloom-filter-publish-building.lua" with { type: "text" };
import bloomFilterPublishReadyIfUnchanged from "./scripts/bloom-filter-publish-ready-if-unchanged.lua" with { type: "text" };
import bloomFilterReserve from "./scripts/bloom-filter-reserve.lua" with { type: "text" };
import cacheDeleteWithInvalidation from "./scripts/cache-delete-with-invalidation.lua" with { type: "text" };
import cacheSetIfNotInvalidated from "./scripts/cache-set-if-not-invalidated.lua" with { type: "text" };
import dynamicConfigFillMissingFields from "./scripts/dynamic-config-fill-missing-fields.lua" with { type: "text" };
import dynamicConfigSetFields from "./scripts/dynamic-config-set-fields.lua" with { type: "text" };
import dynamicConfigSetFieldsIfUnchanged from "./scripts/dynamic-config-set-fields-if-unchanged.lua" with { type: "text" };
import extendCooldown from "./scripts/extend-cooldown.lua" with { type: "text" };
import getValueWithTtl from "./scripts/get-value-with-ttl.lua" with { type: "text" };
import getValuesWithTtl from "./scripts/get-values-with-ttl.lua" with { type: "text" };
import hgetOrSet from "./scripts/hget-or-set.lua" with { type: "text" };
import idempotencyKeyCompleteIfCurrent from "./scripts/idempotency-key-complete-if-current.lua" with { type: "text" };
import idempotencyKeyReleaseIfCurrent from "./scripts/idempotency-key-release-if-current.lua" with { type: "text" };
import idempotencyKeyReserve from "./scripts/idempotency-key-reserve.lua" with { type: "text" };
import pexpireIfValueMatches from "./scripts/pexpire-if-value-matches.lua" with { type: "text" };
import rateLimiterAddAndCheckWindows from "./scripts/rate-limiter-add-and-check-windows.lua" with { type: "text" };
import rateLimiterAddAndCheck from "./scripts/rate-limiter-add-and-check.lua" with { type: "text" };
import rateLimiterAdd from "./scripts/rate-limiter-add.lua" with { type: "text" };
import rateLimiterConsumeOnce from "./scripts/rate-limiter-consume-once.lua" with { type: "text" };
import rateLimiterConsumeWindows from "./scripts/rate-limiter-consume-windows.lua" with { type: "text" };
import rateLimiterConsume from "./scripts/rate-limiter-consume.lua" with { type: "text" };
import rateLimiterGet from "./scripts/rate-limiter-get.lua" with { type: "text" };
import unlinkIfValueMatches from "./scripts/unlink-if-value-matches.lua" with { type: "text" };

export const luaSources: Readonly<Record<string, string>> = {
  "bloom-filter-add.lua": bloomFilterAdd,
  "bloom-filter-ensure-exists.lua": bloomFilterEnsureExists,
  "bloom-filter-exists-if-ready.lua": bloomFilterExistsIfReady,
  "bloom-filter-exists.lua": bloomFilterExists,
  "bloom-filter-mexists-if-ready.lua": bloomFilterMexistsIfReady,
  "bloom-filter-mexists.lua": bloomFilterMexists,
  "bloom-filter-publish-building.lua": bloomFilterPublishBuilding,
  "bloom-filter-publish-ready-if-unchanged.lua": bloomFilterPublishReadyIfUnchanged,
  "bloom-filter-reserve.lua": bloomFilterReserve,
  "cache-delete-with-invalidation.lua": cacheDeleteWithInvalidation,
  "cache-set-if-not-invalidated.lua": cacheSetIfNotInvalidated,
  "dynamic-config-fill-missing-fields.lua": dynamicConfigFillMissingFields,
  "dynamic-config-set-fields.lua": dynamicConfigSetFields,
  "dynamic-config-set-fields-if-unchanged.lua": dynamicConfigSetFieldsIfUnchanged,
  "extend-cooldown.lua": extendCooldown,
  "get-value-with-ttl.lua": getValueWithTtl,
  "get-values-with-ttl.lua": getValuesWithTtl,
  "hget-or-set.lua": hgetOrSet,
  "idempotency-key-complete-if-current.lua": idempotencyKeyCompleteIfCurrent,
  "idempotency-key-release-if-current.lua": idempotencyKeyReleaseIfCurrent,
  "idempotency-key-reserve.lua": idempotencyKeyReserve,
  "pexpire-if-value-matches.lua": pexpireIfValueMatches,
  "rate-limiter-add-and-check-windows.lua": rateLimiterAddAndCheckWindows,
  "rate-limiter-add-and-check.lua": rateLimiterAddAndCheck,
  "rate-limiter-add.lua": rateLimiterAdd,
  "rate-limiter-consume-once.lua": rateLimiterConsumeOnce,
  "rate-limiter-consume-windows.lua": rateLimiterConsumeWindows,
  "rate-limiter-consume.lua": rateLimiterConsume,
  "rate-limiter-get.lua": rateLimiterGet,
  "unlink-if-value-matches.lua": unlinkIfValueMatches,
};
