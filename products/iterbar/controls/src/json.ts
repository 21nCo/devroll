/** A value that survives `JSON.stringify` and `JSON.parse` unchanged. */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

const NOT_JSON = Symbol("not JSON");

/**
 * True when `value` is JSON: null, a boolean, a finite number, a string, or an array or plain object of JSON values
 * with no cycles. `undefined`, functions, symbols, bigints, non-finite numbers, class instances and sparse arrays are
 * not, and neither is an object with getters or setters. No `toJSON` method or getter is called.
 */
export function isJsonValue(value: unknown): value is JsonValue {
  return safeCopy(value) !== NOT_JSON;
}

/**
 * A deep, frozen copy of `value` when it is JSON (see {@link isJsonValue}), read in the same pass that checks it, so
 * later changes to the caller's object never reach the copy; `undefined` when it is not JSON. `-0` becomes `0`, as
 * JSON has it. Never throws, even for a proxy whose traps throw.
 */
export function frozenJsonCopy(value: unknown): JsonValue | undefined {
  const result = safeCopy(value);
  return result === NOT_JSON ? undefined : result;
}

function safeCopy(value: unknown): JsonValue | typeof NOT_JSON {
  try {
    return copy(value, new Set());
  } catch {
    return NOT_JSON;
  }
}

function copy(value: unknown, path: Set<object>): JsonValue | typeof NOT_JSON {
  if (value === null) return null;
  switch (typeof value) {
    case "boolean":
    case "string":
      return value;
    case "number":
      return !Number.isFinite(value) ? NOT_JSON : Object.is(value, -0) ? 0 : value;
    case "object":
      break;
    default:
      return NOT_JSON;
  }
  const object = value as object;
  if (path.has(object)) return NOT_JSON;
  path.add(object);
  try {
    if (Array.isArray(object)) {
      const items: JsonValue[] = [];
      for (let index = 0; index < object.length; index += 1) {
        const item = copy(dataValue(object, String(index)), path);
        if (item === NOT_JSON) return NOT_JSON;
        items.push(item);
      }
      return Object.freeze(items) as JsonValue[];
    }
    const prototype = Object.getPrototypeOf(object);
    if (prototype !== Object.prototype && prototype !== null) return NOT_JSON;
    if (Object.getOwnPropertySymbols(object).length) return NOT_JSON;
    const fields: Record<string, JsonValue> = {};
    for (const key of Object.keys(object)) {
      const field = copy(dataValue(object, key), path);
      if (field === NOT_JSON) return NOT_JSON;
      Object.defineProperty(fields, key, { value: field, enumerable: true, writable: true, configurable: true });
    }
    return Object.freeze(fields);
  } finally {
    path.delete(object);
  }
}

/** The value of an own data property; {@link NOT_JSON} for a missing property (a sparse array hole) or an accessor. */
function dataValue(object: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  return descriptor && "value" in descriptor ? descriptor.value : NOT_JSON;
}
