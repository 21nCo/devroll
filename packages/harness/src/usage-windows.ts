import type { LimitWindow } from "./cli-records.js";
import { assertKind } from "./cli-version.js";
import type { KnownAgentKind as Kind } from "./types.js";
import { asNumber, asRecord, asString } from "./values.js";

export function usageWindows(kind: Kind, record: unknown): readonly LimitWindow[] {
  assertKind(kind);
  if (kind === "codex") return [];
  const raw = asRecord(record);
  if (!raw || (raw.type !== undefined && raw.type !== "rate_limit_event")) return [];
  const info = Object.hasOwn(raw, "rate_limit_info") ? asRecord(raw.rate_limit_info) : raw;
  if (!info) return [];

  const windows = new Map<string, LimitWindow>();
  function merge(name: unknown, value: unknown): void {
    if (typeof name !== "string" || !/^[a-z0-9_]{1,40}$/.test(name)) return;
    const previous = windows.get(name);
    if (!previous && windows.size >= 8) return;
    const fields = asRecord(value);
    const utilization = asNumber(fields?.utilization);
    const seconds = asNumber(fields?.resetsAt);
    const status = asString(fields?.status);
    const entry = previous ?? { window: name, utilization: null, resetsAt: null, status: null };
    if (utilization !== null && utilization >= 0 && utilization <= 10) entry.utilization = utilization;
    if (seconds !== null && seconds > 0 && seconds < 32_503_680_000) entry.resetsAt = new Date(seconds * 1000).toISOString();
    if (status && /^[a-z_]{1,32}$/.test(status)) entry.status = status;
    windows.set(name, entry);
  }

  const unified = asRecord(info.unifiedWindows);
  if (unified) {
    for (const name in unified) {
      if (Object.hasOwn(unified, name)) merge(name, unified[name]);
      if (windows.size === 8) break;
    }
  }
  merge(info.rateLimitType, info);
  return [...windows.values()];
}
