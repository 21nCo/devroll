/** Defensive readers for JSON the agent CLIs print. Their shapes change between releases. */

export type JsonRecord = Record<string, unknown>;

export function asRecord(value: unknown): JsonRecord | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as JsonRecord : null;
}

export function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function parseJsonLine(line: string): JsonRecord | null {
  try { return asRecord(JSON.parse(line)); }
  catch { return null; }
}

const SUMMARY_LIMIT = 300;

export function clip(text: string, limit = SUMMARY_LIMIT): string {
  const flat = text.trim();
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}

const SUMMARY_KEYS = ["command", "file_path", "path", "notebook_path", "pattern", "url", "query", "description", "prompt"];

/** One line a person can read for a tool call: its most telling argument, or the arguments as JSON. */
export function summarizeToolInput(input: unknown): string {
  const record = asRecord(input);
  if (!record) return typeof input === "string" ? clip(input) : "";
  for (const key of SUMMARY_KEYS) {
    const value = asString(record[key]);
    if (value) return clip(value);
  }
  return Object.keys(record).length === 0 ? "" : clip(JSON.stringify(record));
}

/** Text of a tool result, which is a string or a list of content blocks. */
export function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block) => asString(asRecord(block)?.text) ?? "").filter(Boolean).join("\n");
}
