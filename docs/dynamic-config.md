# Dynamic Config

`DynamicConfig` stores runtime fields in a Valkey hash under:

```txt
dynamic-config:{key}
```

Fields are declared with `fieldTypes`. A default is used only when no value is set, and defaults are never written to Valkey. The value of a field is:

1. the value in the hash,
2. otherwise the saved value from `loadMissingFields`, when it is set,
3. otherwise the value in `defaultFields`.

Changing a default in code therefore takes effect on an existing hash, except for defaults that an earlier version already [stored there](#upgrading-from-a-version-that-stored-defaults).

Use `setField()` or `setFields()` to update values. Updates are written with a Lua script that performs `HSET` and `PUBLISH` in one roundtrip.

Each instance subscribes to `dynamic-config:*` and applies matching field updates from pub/sub. Call `close()` in tests and shutdown paths to remove handlers and clear refresh timers.

## Import

```ts
import { DynamicConfig } from "valkyries";
```

or:

```ts
import { DynamicConfig } from "valkyries/dynamic-config";
```

## Constructor

```ts
const flags = new DynamicConfig({
  key: "feature-flags",
  fieldTypes: { enabled: "boolean", sampleRate: "number" },
  defaultFields: { enabled: false, sampleRate: 0 },
});
```

```ts
type DynamicConfigOptions = {
  staleTtlSeconds?: number | null;
  key: string;
  fieldTypes: Record<string, "string" | "number" | "boolean">;
  defaultFields: Record<string, string | number | boolean>;
  loadMissingFields?: (
    names: readonly string[],
  ) => Promise<Readonly<Record<string, string | number | boolean | null>>>;
  client?: GlideClient;
  inflightRetryAttempts?: number;
  inflightRetryDelayMs?: number;
};
```

- `staleTtlSeconds`: refresh interval for local fields. Defaults to `60`.
- `key`: logical config name. The hash key is `dynamic-config:${key}`.
- `fieldTypes`: allowed fields and primitive types. The field name `__generation` and names that start with `__no-saved-value:` are reserved.
- `defaultFields`: the value of each field that has no value set. Never written to Valkey.
- `loadMissingFields`: optional loader for saved values. See [Keeping values outside Valkey](#keeping-values-outside-valkey).
- `client`: optional `@valkey/valkey-glide` client. Defaults to the package dynamic-config client.
- `inflightRetryAttempts`: attempts for a locally rejected, inflight-saturated Valkey command. Defaults to `VALKEY_INFLIGHT_RETRY_ATTEMPTS` or `3`.
- `inflightRetryDelayMs`: minimum backoff between saturation retries. Defaults to `VALKEY_INFLIGHT_RETRY_DELAY_MS` or `1000`; retry delays are jittered up to five times this value.

Only Glide's local `Reached maximum inflight requests` rejection is retried. Other Valkey errors are returned immediately; a failed refresh remains eligible for the next refresh interval, and failed writes leave local fields unchanged.

The constructor starts initialization immediately. Call `waitForInitialization()` before reading fields during startup. An initialization failure is always passed to the Valkey error handler, in every `NODE_ENV`, so it never surfaces as an unhandled rejection; `waitForInitialization()` still rejects with the same error.

A caller that catches the rejection can keep running. After a failed first load, the refresh timer tries again every `staleTtlSeconds` and updates from pub/sub still apply; until a load succeeds, `getFields()` can lack fields. After a failed subscription, the timer still runs, and `subscribe()` tries the subscription again. An invalid schema, such as an unknown field type or a missing default, starts neither. Call `close()` to discard an instance whose initialization failed.

Outside `NODE_ENV=test`, constructing multiple `DynamicConfig` instances with the same key throws.

## Keeping values outside Valkey

Valkey can lose its data. By default a config whose hash is gone goes back to `defaultFields`. When the application also saves its values in a database, pass `loadMissingFields` to restore them instead:

```ts
const flags = new DynamicConfig({
  key: "feature-flags",
  fieldTypes: { enabled: "boolean", sampleRate: "number" },
  defaultFields: { enabled: false, sampleRate: 0 },
  loadMissingFields: (names) => readSavedFields("feature-flags", names),
});
```

- It runs during initialization and refresh. It gets the names of the fields that are not in the hash and have not been loaded since the hash was created.
- Return only the fields that have a saved value. The others, and any that are `null`, get their default. A value that does not fit its field type throws.
- Only restored values are written and published, so other instances apply them at once.
- A field that another writer sets in the meantime keeps that value, so save a change in the database first and call `setFields()` after that.
- When it throws, no value or marker is written, though the hash may already have its `__generation` entry (see [Markers](#markers)). Initialization rejects, and a refresh keeps the local values and runs again at the next interval. Throw instead of returning a partial result: a field left out counts as having no saved value.
- It does not detect a value in Valkey that differs from the saved one. If Valkey loses the hash between a database save and its `setFields()` call, a load that read the database before the save can restore the older value, or record that there is none, until that call.
- If the hash is cleared while it runs, its result is used locally but not stored, because a newer value may have been cleared too. The next refresh loads again.
- Pass it in every process that uses the key. A process without it uses the defaults for fields that no other process has restored.

### Markers

For each field the loader has no saved value for, the hash gets an entry named `__no-saved-value:{name}` that holds the field type. The loader is not asked about that field again while the entry exists. The hash also gets a `__generation` entry with a random value, which shows whether the hash was cleared during a load. Version 0.20.0 stores loaded values without checking it, so a stale load is ruled out only once every process is upgraded. Neither is ever returned as a field.

- A field that a deploy adds has no marker, so its saved value is loaded. A field whose type changes is loaded again.
- Deleting the hash deletes the markers, so the next refresh loads every saved value again.
- `setFields()` and `setFieldsIfUnchanged()` remove the markers of the fields they write.
- A value that is added to the database without one of those calls is not loaded while the marker exists. Call `setFields()`, or delete the marker or the hash.

## Upgrading from a version that stored defaults

Versions up to 0.19 wrote every default into the hash. Those entries are ordinary values now: they win over the saved value and over a changed default until the hash is cleared.

Older processes write defaults again whenever they start or refresh, and they do not remove markers. Clear the hash (`DEL dynamic-config:{key}`) after the last older process is gone. A config with `loadMissingFields` restores its saved values at the next refresh. Every value that is only in Valkey, including all of them without a loader, is lost, so write those again afterwards, or delete each old-default field and its corresponding `__no-saved-value:{name}` marker with `HDEL`.

## Public Properties

- `staleTtl`: refresh interval in seconds.
- `key`: Valkey hash key.
- `fields`: local field map.
- `fieldTypes`: field schema.
- `defaultFields`: default values.
- `initialization`: initialization promise.

## `waitForInitialization()`

```ts
config.waitForInitialization(): Promise<void>
```

Waits for field validation, initial field loading, pub/sub subscription, and timer creation. Loading and subscribing run at the same time, and a value that this instance writes or receives during the load is kept. An update that another instance publishes before the subscription is connected is not received; if the load missed it too, the next refresh applies it.

The shared subscription client uses a 2-second native connection timeout and a per-attempt creation deadline (`VALKEY_SUBSCRIPTION_CREATION_TIMEOUT_MS`, default 5 seconds). A creation that rejects or reaches the deadline is retried up to `VALKEY_SUBSCRIPTION_CREATION_ATTEMPTS` total attempts (default 3), with exponential backoff starting at 1 second and capped at 5 seconds. A failure that will be retried is emitted as a Node process warning of type `ValkeySubscriptionWarning` (see `process.on("warning")`), not through the Valkey error handler, so a slow attempt followed by a successful retry never reports an error. The timeout message names the attempt and how long the deadline actually took to fire; a value well above the deadline points at event-loop starvation rather than a stalled connection. A client that finishes creation after its deadline is closed rather than retained, with a warning that gives its real creation time; a native failure that arrives after the deadline is also a warning. Only the final failure when attempts run out goes to the Valkey error handler. Once attempts run out, the cached attempt is cleared and callers receive the last attempt's error; a later explicit call can start a new attempt. Closing the subscription client, as `closeValkeyClients()` does, ends a retry wait at once. If an attempt is still running, closing waits for it to finish or reach its deadline. An attempt that fails then is a warning and is not retried. Neither case counts as a close failure, because no client was left open. Retries do not cancel an unresolved native creation operation.

With the defaults, `waitForInitialization()` can wait about 18 seconds (3 × 5 seconds plus 1 + 2 seconds of backoff) before it rejects. Applications that treat that rejection as fatal still exit once retries run out.

## `getFields()`

```ts
config.getFields(): Record<string, string | number | boolean>
```

Returns a plain object snapshot of local fields.

## `setField(name, value)`

```ts
config.setField(name: string, value: string | number | boolean): Promise<void>
```

Writes one field and publishes the update atomically. Throws for unknown fields or invalid values for the field type.

## `setFields(fields)`

```ts
config.setFields(fields: Record<string, string | number | boolean>): Promise<void>
```

Writes multiple fields and publishes updates atomically. Local state is updated only after the Valkey write succeeds.

## `setFieldsIfUnchanged(expected, fields)`

Use the values from the start of an edit to prevent a stale save from overwriting a newer one.

```ts
const result = await flags.setFieldsIfUnchanged(
  { enabled: false, sampleRate: 0 },
  { sampleRate: 0.25 },
);
if (!result.applied) {
  console.log("Config changed during editing", result.current);
}
```

Each attempt checks every field in `expected` and performs any writes in one atomic Lua script. Include every field whose value the edit depends on, even if you only write a subset. A field that is not in the hash compares as its default. Both arguments must contain at least one field and use the same validation, coercion and encoding as `setFields()`. Numbers and booleans compare by value (for example, stored `1.0` matches the number `1`). Strings compare exactly.

- On a match, the script writes and publishes each entry in `fields` atomically. The method updates local fields and returns `{ applied: true }`.
- On a conflict, it writes and publishes nothing and leaves local fields alone. It returns `{ applied: false, current }`, where `current` contains the parsed values of **all** expected fields at comparison time.

The first attempt compares the usual encoded strings. On a mismatch, TypeScript parses the returned snapshot using the same parser as reads. Invalid stored values throw. If only the encoding differs or a missing field matches its default, the next attempt checks the exact raw snapshot, including which fields were missing. After three unsuccessful attempts the method returns a conflict with the last snapshot, even if the parsed values still match. This bounds retries when another writer keeps changing the representation.

An uncontended match takes one round trip when every expected field is present and its stored encoding matches exactly. An equivalent encoding or a missing field that matches its default requires a second round trip. If a local update overlaps the write and the local fields disagree with it, the method reads the written fields from the primary before returning. It repeats that read once if another update intervenes. A failed read is reported to the Valkey error handler. If the read fails or both reads overlap changes, the cache keeps intervening local edits that differ from both the starting snapshot and the expected value. Otherwise it uses the last primary snapshot or the committed write. Without a stable read, a delayed notification can be indistinguishable from a newer edit, especially when a value changes back to its starting value. Subsequent messages and periodic refresh reconcile it. The returned `applied` flag describes the atomic write.

Use `setField()` or `setFields()` for unconditional writes.

## `refresh()`

```ts
config.refresh(): Promise<void>
```

Refreshes local fields from Valkey when the stale TTL has elapsed. Concurrent refreshes are coalesced by an optimistic timestamp update.

## `holdFields(names)`

```ts
config.holdFields(names: readonly string[]): () => void
```

Preserves existing local overrides across refresh, initialization, and pub/sub messages, and returns a function that removes the hold. A held field without an existing local value still receives its stored value or default during initialization. It is meant for tests that override fields locally:

```ts
const release = config.holdFields(["batch_size"]);
config.fields.set("batch_size", 1);
try {
  // refreshes and updates published by other instances leave batch_size at 1
} finally {
  release();
}
```

Holds stack: a field stays held until every hold on it is released. Calling the same release function again does nothing. Releasing does not restore a value; the next refresh applies the stored value. When none is stored, it applies the value from `loadMissingFields`, or the default. Throws for unknown field names, in which case no field is held. `setField` and `setFields` still update held fields.

## `subscribe()`

```ts
config.subscribe(): Promise<void>
```

Ensures the shared dynamic-config subscription client exists and registers this config's message handler.

## `unsubscribe()`

```ts
config.unsubscribe(): void
```

Removes this config's message handler from the shared pub/sub dispatcher.

## `close()`

```ts
config.close(): Promise<void>
```

Marks the config closed, unsubscribes, clears the refresh timer, and removes it from the global dynamic config registry.

## `stringifyField` and `parseField`

```ts
config.stringifyField(type, value): string;
config.parseField(type, value): string | number | boolean;
```

Helpers used internally for Valkey storage and pub/sub messages.

## `dynamicConfigs`

```ts
import { dynamicConfigs } from "valkyries";
```

Array of live `DynamicConfig` instances. It is used by `closeValkeyClients()` to close configs during shutdown.

## `getBoundedPositiveIntegerField(config, field, limits)`

```ts
import { getBoundedPositiveIntegerField } from "valkyries/dynamic-config";

const batchSize = getBoundedPositiveIntegerField(flags, "batchSize", {
  defaultValue: 100,
  maxValue: 1000,
});
```

Reads a numeric field from `config.fields` and returns it only when it is an integer greater than `0` and at most `limits.maxValue`. Otherwise it returns `limits.defaultValue`.

A missing field, a non-number, a non-integer, `0`, a negative number, and a value above `maxValue` all fall back to `defaultValue`. Values above `maxValue` are treated as invalid and are never clamped to the maximum.

`config` only needs a `fields` map, so any `DynamicConfig` instance works.

## Namespaces and Update Validation

These helpers validate untrusted updates, such as admin edits, before they reach `setFields()`. They are pure: they never read or write Valkey, and they only read `config.fieldTypes`. Authorization, audit history, and response shapes stay in the application.

```ts
import {
  createDynamicConfigRegistry,
  defineDynamicConfigNamespace,
  validateDynamicConfigUpdate,
  validateStrictlyAscending,
} from "valkyries/dynamic-config";

const registry = createDynamicConfigRegistry([
  defineDynamicConfigNamespace({
    namespace: "limits",
    config: limits, // a DynamicConfig
    fields: {
      soft: { minValue: 1, integer: true, description: "Soft limit" },
      hard: { minValue: 1, maxValue: 1000, integer: true },
    },
    validate: (next) => validateStrictlyAscending(next, ["soft", "hard"]),
  }),
]);

const entry = registry.get("limits");
if (entry) {
  await entry.config.waitForInitialization();
  const update = validateDynamicConfigUpdate(entry, entry.config.getFields(), requestBody);
  if (update.changed) await entry.config.setFields(update.changes);
}
```

### `defineDynamicConfigNamespace(definition)`

Returns `definition` unchanged. Throws when `fields` does not have exactly one entry per `config.fieldTypes` key, which catches rules that have drifted from the config schema. Definitions may carry extra application properties, such as labels or access policy. Those properties keep their types through the registry.

```ts
type DynamicConfigNamespaceDefinition = {
  namespace: string;
  config: { fieldTypes: Record<string, "string" | "number" | "boolean"> };
  fields: Record<string, DynamicConfigFieldRules>;
  validate?: (next: Record<string, string | number | boolean>) => void;
};

type DynamicConfigFieldRules = {
  description?: string;
  minValue?: number; // inclusive, number fields
  maxValue?: number; // inclusive, number fields
  maxValueExemption?: string; // why a number field has no maxValue
  integer?: boolean; // number fields must be safe integers
};
```

### `withMaxValueExemption(fields, reason, except?)`

Returns a copy of `fields` that sets `maxValueExemption: reason` on every field without a `maxValue`, skipping the names in `except`.

### `createDynamicConfigRegistry(entries)`

Returns `{ entries, get(namespace) }`. `get` returns `null` for unknown namespaces. Throws on duplicate namespaces.

### `validateDynamicConfigUpdate(definition, current, changes)`

Validates `changes` against the definition and returns `{ changes, next, changed }`. `changes` holds the validated values, `next` is `current` merged with `changes`, and `changed` is true when any requested value differs from `current`. Throws `DynamicConfigValidationError` when:

- `changes` is not a non-empty plain object
- a field name is not in `config.fieldTypes`
- a value does not already have the field's declared type (`boolean`, `string`, or a finite `number`)
- a number breaks the field's `integer`, `minValue`, or `maxValue` rule

After those checks it runs the definition's `validate` hook on `next`. The hook may throw any error.

Unlike `setFields()`, it does not coerce values. For example, `"3"` is rejected for a number field and `"true"` is rejected for a boolean field.

### `getChangedFields(previous, next)`

Shallow diff of two field snapshots: `Record<string, { previous, next }>`. A missing key reads as `undefined`, and `null` or `undefined` snapshots are treated as empty.

### Validators

Use these inside a `validate` hook. Each one throws `DynamicConfigValidationError`.

- `validatePositiveNumberFields(next)`: every number field must be finite and greater than 0.
- `validatePositiveIntegerFields(next)`: every number field must be an integer greater than 0.
- `validateNumberRange(next, field, min, max)`: `next[field]` must be a finite number in `[min, max]`.
- `validateOneOf(next, field, allowed)`: `next[field]` must be one of the `allowed` strings.
- `validateStrictlyAscending(next, fields)`: the named fields must be numbers in strictly ascending order.
