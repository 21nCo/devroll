import { assertKind } from "./cli-version.js";
import { HarnessError } from "./errors.js";
import { assertNoBypassArgs } from "./safety.js";
import type { KnownAgentKind as Kind, PermissionPreset as Permission } from "./types.js";

export type ScopeKey = Readonly<{ kind: Kind; homeKey: string; cwdKey: string; permission: Permission }>;
export type ResumeProof = ScopeKey & { token: string };

export function assertScope(scope: ScopeKey): void {
  assertKind(scope?.kind);
  const { permission, homeKey, cwdKey } = scope;
  if (typeof permission === "string") assertNoBypassArgs([permission]);
  if ((permission !== "edit" && permission !== "read-only") ||
      [homeKey, cwdKey].some((key) => typeof key !== "string" || !key.trim() || key.includes("\0"))) {
    throw new HarnessError("HARNESSFN_INVALID_OPTION", "Invalid CLI launch scope.");
  }
}

export function assertSessionId(token: string): void {
  if (typeof token === "string") assertNoBypassArgs([token]);
  if (typeof token !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,255}$/.test(token)) {
    throw new HarnessError("HARNESSFN_INVALID_OPTION", "Invalid CLI session ID.");
  }
}

/** The host must bind the original session event to its verified scope. */
export function assertResume(scope: ScopeKey, token: string, prior: ResumeProof): void {
  assertScope(scope);
  assertScope(prior);
  assertSessionId(token);
  if (prior.token !== token || prior.kind !== scope.kind || prior.homeKey !== scope.homeKey ||
      prior.cwdKey !== scope.cwdKey || prior.permission !== scope.permission) {
    throw new HarnessError("HARNESSFN_INVALID_OPTION", "Resume proof does not match this CLI launch.");
  }
}
