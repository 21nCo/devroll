/** A value that survives `JSON.stringify` and `JSON.parse` unchanged. */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

/**
 * True when `value` is JSON: null, a boolean, a finite number, a string, or an array or plain object of JSON values
 * with no cycles. `undefined`, functions, symbols, bigints, non-finite numbers, class instances and sparse arrays are
 * not.
 */
export function isJsonValue(value: unknown): value is JsonValue {
  return check(value, new Set());
}

function check(value: unknown, path: Set<object>): boolean {
  if (value === null) return true;
  switch (typeof value) {
    case "boolean":
    case "string":
      return true;
    case "number":
      return Number.isFinite(value);
    case "object":
      break;
    default:
      return false;
  }
  const object = value as object;
  if (path.has(object)) return false;
  path.add(object);
  try {
    if (Array.isArray(object)) {
      for (let index = 0; index < object.length; index += 1) {
        if (!(index in object) || !check(object[index], path)) return false;
      }
      return true;
    }
    const prototype = Object.getPrototypeOf(object);
    if (prototype !== Object.prototype && prototype !== null) return false;
    if (Object.getOwnPropertySymbols(object).length) return false;
    for (const key of Object.keys(object)) {
      if (!check((object as Record<string, unknown>)[key], path)) return false;
    }
    return true;
  } finally {
    path.delete(object);
  }
}

/** A deep copy of a JSON value, so later changes to the caller's object do not reach the registry. */
export function copyJson<T extends JsonValue>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
