import type { DevControlDefinitionBase } from "./definition.js";
import type { JsonValue } from "./json.js";

/** Longest unit a number control may show beside its value. */
export const MAX_UNIT_LENGTH = 16;

/** The bounds of a number control: values from `min` to `max`, on `step`s counted from `min` (or from 0 without one). */
export interface NumberControlOptions {
  readonly min?: number;
  readonly max?: number;
  /** A positive step; any finite number is taken without one. */
  readonly step?: number;
  /** A short unit shown beside the value, such as `"ms"` or `"%"`. */
  readonly unit?: string;
}

/**
 * A number in bounds; its state is the number, `initial` until a run. Without `initial` it starts at `min`, or at 0
 * (or `max` when `max` is below 0) without a `min`.
 */
export interface NumberControlDefinition extends DevControlDefinitionBase {
  readonly kind: "number";
  readonly options?: NumberControlOptions;
  readonly initial?: number;
}

/** The bounds of a date control, as ISO dates (`YYYY-MM-DD`), both inclusive. */
export interface DateControlOptions {
  readonly min?: string;
  readonly max?: string;
}

/** A calendar date in ISO form (`YYYY-MM-DD`); its state is the date, `initial` (default `null`, no date) until a run. */
export interface DateControlDefinition extends DevControlDefinitionBase {
  readonly kind: "date";
  readonly options?: DateControlOptions;
  readonly initial?: string;
}

/** Applies the new number. The control's state changes only when it returns (or its promise resolves). */
export type NumberHandler = (value: number) => unknown;
/** Applies the new date (`YYYY-MM-DD`). The control's state changes only when it returns (or its promise resolves). */
export type DateHandler = (date: string) => unknown;

/** A number or date control's bounds, as `list()` shows them; only the bounds the definition set are present. */
export interface DevControlBounds {
  readonly min?: number | string;
  readonly max?: number | string;
  readonly step?: number;
  readonly unit?: string;
}

/** What validating a number or date definition yields: its frozen bounds and its initial state. */
export interface BoundedKind {
  readonly bounds: DevControlBounds;
  readonly initial: JsonValue;
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Whether `value` is a real calendar date written as `YYYY-MM-DD`, in years 0001 to 9999 (what a date field can show). */
export function isIsoDate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = ISO_DATE.exec(value);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/**
 * Checks a number control's `options` and `initial`; returns the problem as text through `invalid`, which throws.
 */
export function validateNumberKind(options: unknown, initial: unknown, invalid: (problem: string) => never): BoundedKind {
  const given = options === undefined ? {} : options;
  if (typeof given !== "object" || given === null || Array.isArray(given)
    || Object.keys(given).some((key) => !["min", "max", "step", "unit"].includes(key))) {
    return invalid("options must be an object with only min, max, step and unit");
  }
  const { min, max, step, unit } = given as Record<string, unknown>;
  for (const [name, value] of [["min", min], ["max", max]] as const) {
    if (value !== undefined && !Number.isFinite(value)) return invalid(`${name} must be a finite number`);
  }
  if (min !== undefined && max !== undefined && (min as number) > (max as number)) return invalid("min must not be above max");
  if (step !== undefined && (!Number.isFinite(step) || (step as number) <= 0)) return invalid("step must be a positive number");
  if (unit !== undefined && (typeof unit !== "string" || !unit.trim() || unit.length > MAX_UNIT_LENGTH)) {
    return invalid(`unit must be a non-empty string of at most ${MAX_UNIT_LENGTH} characters`);
  }
  const bounds = Object.freeze(Object.fromEntries(Object.entries({ min, max, step, unit }).filter(([, value]) => value !== undefined))) as DevControlBounds;
  const start = initial ?? (min ?? (max !== undefined && (max as number) < 0 ? max : 0));
  const problem = numberProblem(bounds, start);
  if (problem) return invalid(initial === undefined ? `it needs an initial value: the default ${String(start)} ${problem}` : `initial ${problem}`);
  return { bounds, initial: start as number };
}

/** Checks a date control's `options` and `initial`; returns the problem as text through `invalid`, which throws. */
export function validateDateKind(options: unknown, initial: unknown, invalid: (problem: string) => never): BoundedKind {
  const given = options === undefined ? {} : options;
  if (typeof given !== "object" || given === null || Array.isArray(given)
    || Object.keys(given).some((key) => key !== "min" && key !== "max")) {
    return invalid("options must be an object with only min and max");
  }
  const { min, max } = given as Record<string, unknown>;
  for (const [name, value] of [["min", min], ["max", max]] as const) {
    if (value !== undefined && !isIsoDate(value)) return invalid(`${name} must be an ISO date (YYYY-MM-DD)`);
  }
  if (min !== undefined && max !== undefined && (min as string) > (max as string)) return invalid("min must not be after max");
  const bounds = Object.freeze(Object.fromEntries(Object.entries({ min, max }).filter(([, value]) => value !== undefined))) as DevControlBounds;
  if (initial !== undefined) {
    const problem = dateProblem(bounds, initial);
    if (problem) return invalid(`initial ${problem}`);
  }
  return { bounds, initial: (initial ?? null) as JsonValue };
}

/** Why a number control with `bounds` refuses `value`, or `null` when it takes it. */
export function numberProblem(bounds: DevControlBounds, value: unknown): string | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return "must be a finite number";
  const min = bounds.min as number | undefined;
  const max = bounds.max as number | undefined;
  if (min !== undefined && value < min) return `must be at least ${min}`;
  if (max !== undefined && value > max) return `must be at most ${max}`;
  if (bounds.step !== undefined && !onStep(value, min ?? 0, bounds.step)) {
    return `must be ${min ?? 0} plus a multiple of ${bounds.step}`;
  }
  return null;
}

/** Why a date control with `bounds` refuses `value`, or `null` when it takes it. */
export function dateProblem(bounds: DevControlBounds, value: unknown): string | null {
  if (!isIsoDate(value)) return "must be an ISO date (YYYY-MM-DD)";
  if (bounds.min !== undefined && value < (bounds.min as string)) return `must be on or after ${bounds.min}`;
  if (bounds.max !== undefined && value > (bounds.max as string)) return `must be on or before ${bounds.max}`;
  return null;
}

/**
 * Whether `value` is `base` plus a whole number of `step`s. Whole numbers (within the safe integers) are checked
 * exactly, and numbers written with few decimals (10000000.100004) that fall exactly on the decimal grid are taken;
 * anything else is allowed only the rounding of the numbers involved (a
 * few units in the last place, so `48 * 0.1` is on a 0.1 step), never more than a hundredth of a step.
 */
function onStep(value: number, base: number, step: number): boolean {
  const places = Math.max(decimals(value), decimals(base), decimals(step));
  if (places <= 15) {
    const scale = 10 ** places;
    const [v, b, s] = [value, base, step].map((part) => Math.round(part * scale));
    if ([v!, b!, s!, v! - b!].every((part) => Math.abs(part) <= Number.MAX_SAFE_INTEGER)) {
      if ((v! - b!) % s! === 0) return true;
      // Whole numbers are exact, so for them the remainder is the answer; decimals may carry rounding (48 * 0.1).
      if (places === 0) return false;
    }
  }
  const nearest = base + Math.round((value - base) / step) * step;
  const rounding = 16 * Number.EPSILON * (Math.abs(value) + Math.abs(base));
  return Math.abs(value - nearest) <= Math.min(step * 1e-2, Math.max(step * 1e-9, rounding));
}

/** How many decimals `value` is written with, or `Infinity` when JavaScript writes it with an exponent. */
function decimals(value: number): number {
  const text = String(value);
  if (/e/i.test(text)) return Number.POSITIVE_INFINITY;
  const point = text.indexOf(".");
  return point === -1 ? 0 : text.length - point - 1;
}
