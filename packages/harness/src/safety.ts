import path from "node:path";

import { HarnessError } from "./errors.js";
import type { CreateAgentSessionOptions, PermissionPreset } from "./types.js";

/** Flags and values that switch off an agent CLI's permission checks or sandbox. Never passed, never accepted. */
const BYPASS_TOKENS = [
  "--dangerously-skip-permissions",
  "--allow-dangerously-skip-permissions",
  "--dangerously-bypass-approvals-and-sandbox",
  "--yolo",
  "--dangerously-bypass-hook-trust",
  "--approve-for-me",
  "bypassPermissions",
  "danger-full-access",
].map((token) => token.toLowerCase());

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PLAIN_VALUE = /^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]*$/;

export function assertSupportedPlatform(): void {
  if (process.platform !== "darwin" && process.platform !== "linux") {
    throw new HarnessError("HARNESSFN_UNSUPPORTED_PLATFORM", `Agent sessions run on macOS and Linux only, not on ${process.platform}.`);
  }
}

function mentionsBypass(value: string): boolean {
  const lowered = value.toLowerCase();
  return BYPASS_TOKENS.some((token) => lowered.includes(token));
}

function refuseBypass(label: string, value: string): void {
  if (mentionsBypass(value)) {
    throw new HarnessError("HARNESSFN_BYPASS_REFUSED", `${label} would switch off the agent's permission checks or sandbox, which is never allowed.`);
  }
}

/** Last check on a finished argument list, before it reaches `spawn`. */
export function assertNoBypassArgs(args: readonly string[]): void {
  for (const arg of args) refuseBypass("A command-line argument", arg);
}

/** A model name or resume token: one plain word that cannot be read as a flag. */
function plainValue(label: string, value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw new HarnessError("HARNESSFN_INVALID_OPTION", `${label} must be a string.`);
  refuseBypass(label, value);
  if (!PLAIN_VALUE.test(value)) throw new HarnessError("HARNESSFN_INVALID_OPTION", `${label} must be a plain name without spaces that does not start with a dash.`);
  return value;
}

function absoluteDirectory(label: string, value: unknown): string {
  if (typeof value !== "string" || !path.isAbsolute(value)) throw new HarnessError("HARNESSFN_INVALID_OPTION", `${label} must be an absolute path.`);
  refuseBypass(label, value);
  return path.resolve(value);
}

/** IDs reported by the running CLI also become arguments on a later resume. */
export function checkResumeToken(token: string): string {
  return plainValue("resumeToken", token)!;
}

export function checkHome(home: string | null | undefined): string | null {
  return home === null || home === undefined ? null : absoluteDirectory("home", home);
}

export function checkExecutable(executable: string | undefined, fallback: string): string {
  if (executable === undefined) return fallback;
  if (typeof executable !== "string" || executable === "") throw new HarnessError("HARNESSFN_INVALID_OPTION", "executable must be a non-empty string.");
  refuseBypass("executable", executable);
  return executable;
}

export function checkEnvAllowlist(names: readonly string[] | undefined): readonly string[] {
  if (names !== undefined && !Array.isArray(names)) throw new HarnessError("HARNESSFN_INVALID_OPTION", "envAllowlist must be an array of variable names.");
  for (const name of names ?? []) {
    if (typeof name !== "string" || !ENV_NAME.test(name)) throw new HarnessError("HARNESSFN_INVALID_OPTION", "envAllowlist entries must be environment variable names.");
  }
  return names ?? [];
}

export interface CheckedStartOptions {
  readonly cwd: string;
  readonly home: string | null;
  readonly model: string | null;
  readonly resumeToken: string | null;
  readonly permission: PermissionPreset;
  readonly envAllowlist: readonly string[];
  readonly executable: string;
}

/** Validates what both adapters share. Throws before anything is started. */
export function checkStartOptions(options: Omit<CreateAgentSessionOptions, "adapter">, defaultExecutable: string): CheckedStartOptions {
  assertSupportedPlatform();
  const permission = options.permission;
  if (typeof permission === "string") refuseBypass("permission", permission);
  if (permission !== "edit" && permission !== "read-only") throw new HarnessError("HARNESSFN_INVALID_OPTION", "permission must be \"edit\" or \"read-only\".");
  for (const [name, server] of Object.entries(options.mcpServers ?? {})) {
    for (const value of [name, server.command, ...(server.args ?? [])]) refuseBypass(`MCP server ${name}`, String(value));
  }
  return {
    cwd: absoluteDirectory("cwd", options.cwd),
    home: checkHome(options.home),
    model: plainValue("model", options.model),
    resumeToken: plainValue("resumeToken", options.resumeToken),
    permission,
    envAllowlist: checkEnvAllowlist(options.envAllowlist),
    executable: checkExecutable(options.executable, defaultExecutable),
  };
}

export function checkAttachmentPath(value: unknown): string {
  return absoluteDirectory("An attachment path", value);
}
