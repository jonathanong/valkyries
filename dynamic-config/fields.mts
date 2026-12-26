import type { DynamicConfigField, DynamicConfigFieldType } from "../types.mts";

/**
 * A hash field with this prefix records that `loadMissingFields` had no saved value for a field.
 * Its value is the field type the loader was asked for. The write scripts use the same prefix.
 */
export const NO_SAVED_VALUE_PREFIX = "__no-saved-value:";

/**
 * A hash field with a random value, stored before the first `loadMissingFields` call. Clearing the
 * hash removes it, so a load that started before the clear can be told apart. The fill script uses
 * the same name.
 */
export const GENERATION_FIELD = "__generation";

export function validateFieldTypes(
  fieldTypes: Record<string, DynamicConfigFieldType>,
  defaultFields: Record<string, DynamicConfigField>,
) {
  if (fieldTypes == null) {
    throw new Error("Field types are required");
  }

  // ⚡ Bolt Optimization:
  // What: Use Object.keys instead of Object.entries for iteration.
  // Why: Avoids O(N) array/tuple allocations and lowers GC pressure.
  // Impact: Faster execution during initialization, especially with many config fields.
  for (const name of Object.keys(fieldTypes)) {
    const type = fieldTypes[name];
    if (name === GENERATION_FIELD || name.startsWith(NO_SAVED_VALUE_PREFIX)) {
      throw new Error(`Field name ${name} is reserved`);
    }
    if (type !== "string" && type !== "number" && type !== "boolean") {
      throw new Error(`Field ${name} has an unknown type: ${String(type)}`);
    }
    if (!(name in defaultFields)) throw new Error(`Default field ${name} is not defined`);
    const defaultValue = defaultFields[name];
    if (type === "string" && typeof defaultValue !== "string") {
      throw new Error(`Default field ${name} is not of type string`);
    }
    if (type === "number" && typeof defaultValue !== "number") {
      throw new Error(`Default field ${name} is not of type number`);
    }
    if (type === "number" && !Number.isFinite(defaultValue)) {
      throw new Error(`Default field ${name} must be a finite number`);
    }
    if (type === "boolean" && typeof defaultValue !== "boolean") {
      throw new Error(`Default field ${name} is not of type boolean`);
    }
  }
}

export function processFieldValue(
  type: DynamicConfigFieldType,
  value: DynamicConfigField,
): DynamicConfigField {
  if (type === "string") return value.toString();
  if (type === "number") return parseFiniteNumber(value);
  if (type === "boolean") {
    if (typeof value === "boolean") return value;
    if (typeof value === "string") return parseBooleanString(value);
    if (typeof value === "number") {
      if (value === 1) return true;
      if (value === 0) return false;
    }
    throw new Error(`Invalid boolean field value: ${String(value)}`);
  }
  throw new Error("Unknown field type");
}

export function stringifyField(type: DynamicConfigFieldType, value: DynamicConfigField): string {
  const normalizedValue = processFieldValue(type, value);
  if (type === "string" || type === "number") return normalizedValue.toString();
  if (type === "boolean") return normalizedValue ? "1" : "0";
  throw new Error("Unknown field type");
}

export function parseField(type: DynamicConfigFieldType, value: string): DynamicConfigField {
  if (type === "string") return value;
  if (type === "number") return parseFiniteNumber(value);
  if (type === "boolean") return parseBooleanString(value);
  throw new Error("Unknown field type");
}

function parseFiniteNumber(value: DynamicConfigField): number {
  if (typeof value === "boolean") {
    throw new Error(`Invalid number field value: ${String(value)}`);
  }
  if (typeof value === "string" && value.trim() === "") {
    throw new Error("Invalid number field value: empty string");
  }
  const numberValue = Number(value);
  if (!Number.isFinite(numberValue)) {
    throw new Error(`Invalid number field value: ${String(value)}`);
  }
  return numberValue;
}

function parseBooleanString(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (normalized === "1" || normalized === "true") return true;
  if (normalized === "0" || normalized === "false") return false;
  throw new Error(`Invalid boolean field value: ${value}`);
}
