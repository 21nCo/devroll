import { spawnSync } from "node:child_process";

import { DevFnError } from "../core/index.js";
import {
  checkForward as checkForwardUnprivileged,
  effectiveProxySettings,
  FORWARD_TARGET_PORT,
  isPortAvailable,
  parseListeners443,
  parseNetstat443,
  probeForward,
  type ForwardCheckResult,
  type ForwardProbe,
  type Listener,
} from "../ports/index.js";
import { trustedProxyRoot } from "../proxy/index.js";
import { ANCHOR, privilegedPlan, renderAnchorRules, renderInstallScript, renderUndoScript, type PrivilegedPlan } from "../proxy/bundled/forward-443.js";

export { parseListeners443, parseNetstat443, type ForwardCheckResult, type ForwardProbe, type Listener };

/** The privileged scripts live in the proxy package, where the first-run setup of an attached app uses them too. */
export {
  ANCHOR, ANCHOR_FILE, LABEL, LOADER_FILE, LOG_FILE, PLIST_FILE, TOKEN_FILE, privilegedPlan, renderAnchorRules, renderInstallScript,
  renderLaunchDaemonPlist, renderLoaderScript, renderUndoScript, validateForwardPort, type ForwardOptions, type PrivilegedPlan,
} from "../proxy/bundled/forward-443.js";
export const DEFAULT_CHECK_HOST = "rhombus.localhost";

export interface ForwardCommandInput {
  action: string | undefined;
  ipv6?: boolean;
  checkHost?: string;
  dryRun: boolean;
  json?: boolean;
  stateDir: string;
  env: NodeJS.ProcessEnv;
}

function requireUnprivilegedMacos(dryRun: boolean): void {
  if (dryRun) return;
  if (process.platform !== "darwin") throw new DevFnError("DEVFN_PREREQUISITE_MISSING", "devroll dev forward-443 supports macOS only. Linux needs no forward (see the proxy docs).");
  if (typeof process.getuid === "function" && process.getuid() === 0) throw new DevFnError("DEVFN_PREREQUISITE_MISSING", "Run devroll dev forward-443 as your normal user. It asks for administrator rights once, only for the step that needs them.");
}

/** With `json`, the script's own messages go to stderr so stdout carries only the JSON result. */
function runPrivileged(plan: PrivilegedPlan, json: boolean): number {
  const result = spawnSync(plan.argv[0], plan.argv.slice(1), { stdio: ["inherit", json ? 2 : "inherit", "inherit"] });
  if (result.error) throw new DevFnError("DEVFN_PREREQUISITE_MISSING", `Could not run sudo: ${result.error.message}`);
  return result.status ?? 1;
}

/** `checkForward` of the ports module, with this command's error for a wrong host. */
export async function checkForward(
  host: string,
  probe?: (address: string, host: string) => Promise<ForwardProbe>,
  scan?: () => Promise<{ listeners: Listener[]; error?: string }>,
): Promise<ForwardCheckResult> {
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i.test(host)) {
    throw new DevFnError("DEVFN_RUNTIME_INVALID", "--check-host must be a hostname such as rhombus.localhost.");
  }
  return await checkForwardUnprivileged(host, probe, scan);
}

export async function forwardCommand(input: ForwardCommandInput): Promise<{ result: Record<string, unknown>; exitCode: number }> {
  const action = input.action;
  if (action === "check") {
    // Without a running proxy, or with port settings nobody can use, nothing can prove an answer.
    const proxy = await effectiveProxySettings(input.stateDir, input.env).catch(() => undefined);
    const root = proxy?.running ? await trustedProxyRoot(proxy.settings, input.env) : undefined;
    const result = await checkForward(input.checkHost ?? DEFAULT_CHECK_HOST, async (address, host) => await probeForward(address, host, root === undefined ? {} : { root }));
    return { result: { ...result }, exitCode: result.ok ? 0 : 1 };
  }
  if (action !== "install" && action !== "undo" && action !== "print") {
    throw new DevFnError("DEVFN_RUNTIME_INVALID", "Usage: devroll dev forward-443 install|check|undo|print [--ipv6|--no-ipv6] [--check-host <name>] [--dry-run].");
  }
  if (action === "undo") {
    const plan = privilegedPlan(renderUndoScript());
    if (input.dryRun) return { result: { ok: true, dryRun: true, script: plan.script }, exitCode: 0 };
    requireUnprivilegedMacos(false);
    const exitCode = runPrivileged(plan, input.json === true);
    return { result: { ok: exitCode === 0, action }, exitCode };
  }
  const targetPort = FORWARD_TARGET_PORT;
  const ipv6 = input.ipv6 ?? await isPortAvailable(0, "tcp", "::1");
  const options = { targetPort, ipv6 };
  if (action === "print") return { result: { ok: true, targetPort, ipv6, anchor: ANCHOR, rules: renderAnchorRules(options) }, exitCode: 0 };
  const plan = privilegedPlan(renderInstallScript(options));
  if (input.dryRun) return { result: { ok: true, dryRun: true, targetPort, ipv6, script: plan.script }, exitCode: 0 };
  requireUnprivilegedMacos(false);
  const exitCode = runPrivileged(plan, input.json === true);
  return { result: { ok: exitCode === 0, action, targetPort, ipv6 }, exitCode };
}
