import {
  ensureDynamicConfigValkeySubscriptionClient,
  addPubSubMessageHandler,
  removePubSubMessageHandler,
  dynamicConfigValkeyClient,
} from "./clients.mts";
import type { GlideClient, PubSubMsg } from "@valkey/valkey-glide";
import type { DynamicConfigOptions, DynamicConfigField, DynamicConfigFieldType } from "./types.mts";
import { handleValkeyError } from "./errors.mts";
import { config } from "./config.mts";
import {
  applyFieldsFromMap,
  fillMissingFields,
  getDynamicConfigFieldsMap,
  readCommittedFields,
  writeDynamicConfigFields,
  writeDynamicConfigFieldsIfUnchanged,
} from "./dynamic-config/storage.mts";
import {
  parseField,
  processFieldValue,
  stringifyField,
  validateFieldTypes,
} from "./dynamic-config/fields.mts";
export { getBoundedPositiveIntegerField } from "./dynamic-config/bounded-field.mts";
export type { BoundedPositiveIntegerLimits } from "./dynamic-config/bounded-field.mts";
export {
  createDynamicConfigRegistry,
  defineDynamicConfigNamespace,
  withMaxValueExemption,
} from "./dynamic-config/registry.mts";
export {
  DynamicConfigValidationError,
  getChangedFields,
  validateDynamicConfigUpdate,
} from "./dynamic-config/validation.mts";
export {
  validateNumberRange,
  validateOneOf,
  validatePositiveIntegerFields,
  validatePositiveNumberFields,
  validateStrictlyAscending,
} from "./dynamic-config/validators.mts";
export type * from "./dynamic-config/types.mts";

const NAMESPACE = "dynamic-config";
const isTest = process.env.NODE_ENV === "test";

export const dynamicConfigs: DynamicConfig[] = [];

/** Reports a failure that no caller awaits. A throwing handler must not become an unhandled rejection. */
function reportBackgroundError(error: unknown, operation: "initialization" | "refresh"): void {
  try {
    handleValkeyError(error);
  } catch (cause) {
    process.emitWarning(
      new AggregateError([error, cause], `DynamicConfig ${operation} error handler threw`, {
        cause,
      }),
    );
  }
}

export class DynamicConfig {
  staleTtl: number;
  key: string;
  fields: Map<string, DynamicConfigField>;
  fieldTypes: Record<string, DynamicConfigFieldType>;
  defaultFields: Record<string, DynamicConfigField>;
  initialization: Promise<void>;
  private fieldsConfig: {
    name: string;
    type: DynamicConfigFieldType;
    defaultValue: DynamicConfigField;
  }[];
  private client: GlideClient;
  private loadMissingFields: DynamicConfigOptions["loadMissingFields"];
  private inflightRetryAttempts: number;
  private inflightRetryDelayMs: number;
  private closed: boolean = false;
  private lastRefresh: number = 0;
  private isRefreshing: boolean = false;
  /** One set per load in flight: the fields that changed since it started, which it must not overwrite. */
  private readonly updatedFieldsByLoad = new Set<Set<string>>();
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private localChange = Symbol();
  private readonly heldFieldCounts = new Map<string, number>();
  private readonly messageHandler = (msg: PubSubMsg) => this.handlePubSubMessage(msg);

  constructor(options: DynamicConfigOptions) {
    this.staleTtl = options.staleTtlSeconds || 60;
    this.key = `${NAMESPACE}:${options.key}`;
    this.fieldTypes = options.fieldTypes;
    this.defaultFields = options.defaultFields;
    this.client = options.client ?? dynamicConfigValkeyClient;
    this.loadMissingFields = options.loadMissingFields;
    this.inflightRetryAttempts = options.inflightRetryAttempts ?? config.inflight_retry_attempts;
    this.inflightRetryDelayMs = options.inflightRetryDelayMs ?? config.inflight_retry_delay_ms;
    this.fields = new Map();

    const keys = Object.keys(this.fieldTypes);
    this.fieldsConfig = [];
    this.fieldsConfig.length = keys.length;
    for (let i = 0; i < keys.length; i++) {
      const name = keys[i];
      this.fieldsConfig[i] = {
        name,
        type: this.fieldTypes[name],
        defaultValue: this.defaultFields[name],
      };
    }
    /* v8 ignore next 3 -- duplicate construction is guarded only outside NODE_ENV=test. */
    if (!isTest && dynamicConfigs.some((config) => config.key === this.key)) {
      throw new Error(`DynamicConfig already initialized: ${this.key}`);
    }
    dynamicConfigs.push(this);
    this.initialization = this.initialize();
    // Observe startup failures in every NODE_ENV so they never become unhandled rejections.
    this.initialization.catch((err) => reportBackgroundError(err, "initialization"));
  }

  async initialize() {
    this.validateFieldTypes();
    // Subscribe while loading, so that a failed load leaves an instance that still receives updates.
    // An update published before the client connects is missed until the next refresh.
    const subscription = this.subscribe();
    // A failed load rejects first and leaves this promise unawaited. The client reports its failure.
    subscription.catch(() => {});
    try {
      await this.loadInitialFields();
    } finally {
      // Also after a failed load, so that a caller that keeps running recovers.
      if (!this.closed) this.createRefreshTimer();
    }
    await subscription;
  }

  private async loadInitialFields(): Promise<void> {
    const updatedFields = new Set<string>();
    this.updatedFieldsByLoad.add(updatedFields);
    try {
      const fieldsMap = await this.getFieldsMap();
      // Parse every field before changing any, so that an invalid stored value changes nothing.
      const loaded = new Map<string, DynamicConfigField>();
      await applyFieldsFromMap({ fields: loaded, fieldsMap, fieldsConfig: this.fieldsConfig });

      // Keep identity stable for callers that captured `fields` by reference.
      // Held fields and fields updated during the load keep the value they already have.
      const keepsValue = (name: string) =>
        this.fields.has(name) && (this.heldFieldCounts.has(name) || updatedFields.has(name));
      for (const name of this.fields.keys()) {
        if (!keepsValue(name)) this.fields.delete(name);
      }
      for (const [name, value] of loaded) {
        if (!keepsValue(name)) this.fields.set(name, value);
      }
      this.lastRefresh = Date.now();
    } finally {
      this.updatedFieldsByLoad.delete(updatedFields);
    }
  }

  private recordFieldUpdate(name: string): void {
    for (const updatedFields of this.updatedFieldsByLoad) updatedFields.add(name);
  }

  async waitForInitialization(): Promise<void> {
    await this.initialization;
  }

  private validateFieldTypes() {
    validateFieldTypes(this.fieldTypes, this.defaultFields);
  }

  stringifyField = stringifyField;
  parseField = parseField;

  private async getFieldsMap(): Promise<Record<string, { field: unknown; value: unknown }>> {
    const { key, client, fieldsConfig, loadMissingFields } = this;
    const retryOptions = this.inflightRetryOptions;
    const fieldsMap = await getDynamicConfigFieldsMap(key, client, retryOptions);
    if (!loadMissingFields) return fieldsMap;
    return fillMissingFields({
      key,
      fieldsMap,
      fieldsConfig,
      loadMissingFields,
      client,
      retryOptions,
    });
  }

  private get inflightRetryOptions() {
    return {
      attempts: this.inflightRetryAttempts,
      delayMs: this.inflightRetryDelayMs,
    };
  }

  private async applyFieldsFromMap(
    fieldsMap: Record<string, { field: unknown; value: unknown }>,
    skipFieldNames: ReadonlySet<string> = new Set(),
  ): Promise<void> {
    await applyFieldsFromMap({
      fields: this.fields,
      fieldsMap,
      fieldsConfig: this.fieldsConfig,
      skipFieldNames: {
        has: (name) => skipFieldNames.has(name) || this.heldFieldCounts.has(name),
      },
    });
  }

  /**
   * Stops refresh, initialization and pub/sub messages from changing the named fields
   * until the returned function is called. Holds stack per field. Releasing a hold
   * does not restore any value; the next refresh applies the stored, saved or default value.
   * Intended for tests that override fields locally.
   */
  holdFields(names: readonly string[]): () => void {
    for (const name of names) {
      if (!Object.hasOwn(this.fieldTypes, name)) {
        throw new Error(`Unknown field: ${name}`);
      }
    }
    const held = [...names];
    for (const name of held) {
      this.heldFieldCounts.set(name, (this.heldFieldCounts.get(name) ?? 0) + 1);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const name of held) {
        // Every name in `held` was counted above and is released at most once.
        const remaining = (this.heldFieldCounts.get(name) as number) - 1;
        if (remaining === 0) {
          this.heldFieldCounts.delete(name);
        } else {
          this.heldFieldCounts.set(name, remaining);
        }
      }
    };
  }

  async subscribe(): Promise<void> {
    if (this.closed) return;
    try {
      await ensureDynamicConfigValkeySubscriptionClient();
    } catch (error) {
      // A closed config no longer needs the subscription. The client already reported or warned.
      if (this.closed) return;
      throw error;
    }
    /* v8 ignore next -- closing during the subscription await is a shutdown race guard. */
    if (this.closed) return;
    addPubSubMessageHandler(this.messageHandler);
  }

  // Unsubscribe from pub/sub
  unsubscribe(): void {
    removePubSubMessageHandler(this.messageHandler);
  }

  private handlePubSubMessage(msg: PubSubMsg) {
    const channel = msg.channel.toString();
    const prefix = `${this.key}:`;

    // Only process messages for this config's key
    if (!channel.startsWith(prefix)) return;

    const fieldName = channel.slice(prefix.length);
    const type = this.fieldTypes[fieldName];
    if (!type) return;

    // Record the update even when held, so a refresh in flight does not write back an
    // older stored value if the hold is released before it applies.
    this.recordFieldUpdate(fieldName);
    if (this.heldFieldCounts.has(fieldName)) return;
    const value = parseField(type, msg.message.toString());
    this.localChange = Symbol();
    this.fields.set(fieldName, value);
  }

  createRefreshTimer() {
    const refreshInterval = Math.max(this.staleTtl * 1000, 1000); // Convert to ms, minimum 1 second
    this.refreshTimer = setInterval(() => {
      this.refresh().catch((err) => reportBackgroundError(err, "refresh"));
    }, refreshInterval);
    this.refreshTimer.unref(); // Do not hold the event loop open if the process wants to exit
  }

  close(): Promise<void> {
    this.closed = true;
    this.unsubscribe();
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
    const idx = dynamicConfigs.indexOf(this);
    if (idx !== -1) dynamicConfigs.splice(idx, 1);
    return Promise.resolve();
  }

  async refresh() {
    if (this.closed) return;
    if (this.isRefreshing) return;
    const now = Date.now();
    if (now - this.lastRefresh < this.staleTtl * 1000) return;
    this.lastRefresh = now; // Optimistic claim: prevents concurrent duplicate refreshes
    const updatedFields = new Set<string>();
    this.updatedFieldsByLoad.add(updatedFields);
    this.isRefreshing = true;
    try {
      const fieldsMap = await this.getFieldsMap();
      await this.applyFieldsFromMap(fieldsMap, updatedFields);
      this.localChange = Symbol();
    } catch (err) {
      /* v8 ignore next -- transient Valkey failures are environment-dependent. */
      this.lastRefresh = 0; // Reset so the next interval can retry after a transient failure
      /* v8 ignore next -- rethrow preserves caller-visible refresh failure semantics. */
      throw err;
    } finally {
      this.updatedFieldsByLoad.delete(updatedFields);
      this.isRefreshing = false;
    }
  }

  getFields(): Record<string, DynamicConfigField> {
    const result: Record<string, DynamicConfigField> = {};
    for (const [name, value] of this.fields.entries()) {
      result[name] = value;
    }
    return result;
  }

  private prepareFields(fields: Record<string, DynamicConfigField>) {
    const toApplyNames: string[] = [];
    const toApplyValues: DynamicConfigField[] = [];
    const args: string[] = [];

    // Use for-in to iterate over fields without allocating an array of entries
    for (const name in fields) {
      if (!Object.hasOwn(fields, name)) continue;

      const type = this.fieldTypes[name];
      if (!type) {
        throw new Error(`Unknown field: ${name}`);
      }

      const value = fields[name];
      const processedValue = processFieldValue(type, value);

      toApplyNames.push(name);
      toApplyValues.push(processedValue);
      args.push(name, stringifyField(type, processedValue));
    }

    return { toApplyNames, toApplyValues, args };
  }

  // set the fields in valkey and publish change events atomically via Lua script,
  // then apply local state only after a successful write
  async setFields(fields: Record<string, DynamicConfigField>): Promise<void> {
    const { toApplyNames, toApplyValues, args } = this.prepareFields(fields);
    await writeDynamicConfigFields({
      key: this.key,
      args,
      client: this.client,
      retryOptions: this.inflightRetryOptions,
    });

    for (let i = 0; i < toApplyNames.length; i += 1) {
      this.localChange = Symbol();
      this.recordFieldUpdate(toApplyNames[i]);
      this.fields.set(toApplyNames[i], toApplyValues[i]);
    }
  }

  async setFieldsIfUnchanged(
    expected: Record<string, DynamicConfigField>,
    fields: Record<string, DynamicConfigField>,
  ): Promise<{ applied: true } | { applied: false; current: Record<string, DynamicConfigField> }> {
    const checks = this.prepareFields(expected);
    const writes = this.prepareFields(fields);
    const options = {
      key: this.key,
      fieldTypes: this.fieldTypes,
      defaults: this.defaultFields,
      client: this.client,
      retryOptions: this.inflightRetryOptions,
    };
    // Detect interference only. Local arrival order says nothing about commit order.
    const names = writes.toApplyNames;
    const initial = names.map((name) => this.fields.get(name));
    let before = this.localChange;
    const current = await writeDynamicConfigFieldsIfUnchanged(
      options,
      checks.toApplyNames,
      checks.toApplyValues,
      writes.args,
    );
    if (current) return { applied: false, current };

    let values = writes.toApplyValues;
    if (
      before !== this.localChange &&
      names.some((name, i) => this.fields.get(name) !== values[i])
    ) {
      let stable = false;
      try {
        for (let attempt = 0; attempt < 2; attempt++) {
          before = this.localChange;
          values = await readCommittedFields(options, names);
          if (before === this.localChange) {
            stable = true;
            break;
          }
        }
      } catch (error) {
        // The script already committed. A read failure cannot undo it.
        handleValkeyError(error);
      }
      if (!stable) {
        // With no uninterrupted read, preserve intervening edits but never
        // restore the expected value that the script just replaced.
        const previous = new Map(
          checks.toApplyNames.map((name, i) => [name, checks.toApplyValues[i]]),
        );
        values = names.map((name, i) => {
          const local = this.fields.get(name);
          return local !== undefined && local !== initial[i] && local !== previous.get(name)
            ? local
            : values[i];
        });
      }
    }
    this.localChange = Symbol();
    for (const [i, name] of names.entries()) {
      this.recordFieldUpdate(name);
      this.fields.set(name, values[i]);
    }
    return { applied: true };
  }

  setField(name: string, value: DynamicConfigField): Promise<void> {
    return this.setFields({ [name]: value });
  }
}
