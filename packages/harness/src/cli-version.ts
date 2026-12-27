import { HarnessError } from "./errors.js";
import type { KnownAgentKind as Kind } from "./types.js";
import { meetsVersionFloor } from "./version.js";

export type Range = Readonly<{ minimum: string; belowMajor: number }>;
export type Profile = "one-shot" | "session";
export type VersionResult = {
  version: string | null;
  ok: boolean;
  reason: "ok" | "malformed" | "prerelease" | "below-minimum" | "major-unsupported";
};

export function assertKind(kind: Kind): void {
  if (kind !== "codex" && kind !== "claude-code") {
    throw new HarnessError("HARNESSFN_INVALID_OPTION", "Unknown CLI kind.");
  }
}

export function cliRange(kind: Kind, profile: Profile): Range {
  assertKind(kind);
  if (profile !== "one-shot" && profile !== "session") {
    throw new HarnessError("HARNESSFN_INVALID_OPTION", "Unknown CLI profile.");
  }
  const session = profile === "session";
  return kind === "codex"
    ? { minimum: session ? "0.180.0" : "0.162.1", belowMajor: 1 }
    : { minimum: session ? "2.1.314" : "2.1.296", belowMajor: 3 };
}

function majorOf(triplet: string): number | null {
  if (typeof triplet !== "string" || !/^\d+\.\d+\.\d+$/.test(triplet)) return null;
  const parts = triplet.split(".");
  if (parts.some((part) => /^0\d/.test(part) || !Number.isSafeInteger(Number(part)))) return null;
  return Number(parts[0]);
}

// Accept a bare token or one of the two CLI banners, never a version embedded in a diagnostic.
const BANNER = /^[ \t]*(?:(?:codex-cli[ \t]+([^\s]+))|([^\s]+)(?:[ \t]+\(Claude Code\))?)[ \t]*(?:\r?\n)?$/;
const TOKEN = /^v?(\d+\.\d+\.\d+)(-[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?(?:\+[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?$/;

export function checkCliVersion(output: string, range: Range): VersionResult {
  const floor = majorOf(range?.minimum);
  if (floor === null || !Number.isSafeInteger(range.belowMajor) || range.belowMajor <= floor) {
    throw new HarnessError("HARNESSFN_INVALID_OPTION", "Invalid CLI version range.");
  }
  const malformed: VersionResult = { version: null, ok: false, reason: "malformed" };
  const banner = typeof output === "string" && BANNER.exec(output);
  if (!banner) return malformed;
  const match = TOKEN.exec(banner[1] ?? banner[2]);
  if (!match) return malformed;
  const [, core, suffix = ""] = match;
  const major = majorOf(core);
  if (major === null || suffix.slice(1).split(".").some((id) => /^0\d+$/.test(id))) return malformed;
  if (suffix) return { version: core + suffix, ok: false, reason: "prerelease" };
  if (major >= range.belowMajor) return { version: core, ok: false, reason: "major-unsupported" };
  const ok = meetsVersionFloor(core, range.minimum);
  return { version: core, ok, reason: ok ? "ok" : "below-minimum" };
}
