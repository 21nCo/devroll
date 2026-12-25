import { buildAgentEnvironment } from "./environment.js";
import { runCommand, type CommandOutput } from "./process.js";
import { assertSupportedPlatform, checkExecutable, checkHome } from "./safety.js";
import type { AgentAdapter, AgentProbe } from "./types.js";
import { meetsVersionFloor, parseVersion } from "./version.js";

const PROBE_TIMEOUT_MS = 15_000;

export interface ProbeCliInput {
  readonly options: Parameters<AgentAdapter["probe"]>[0];
  readonly defaultExecutable: string;
  readonly homeVariable: string;
  readonly versionFloor: string;
  /** Arguments of the CLI's own sign-in status command. */
  readonly statusArgs: readonly string[];
  readonly readStatus: (output: CommandOutput) => Pick<AgentProbe, "signedIn" | "account">;
}

/** Asks a CLI for its version and sign-in state. Starts no model session. */
export async function probeCli(input: ProbeCliInput): Promise<AgentProbe> {
  assertSupportedPlatform();
  const command = checkExecutable(input.options.executable, input.defaultExecutable);
  const env = buildAgentEnvironment({ homeVariable: input.homeVariable, home: checkHome(input.options.home), envAllowlist: [] });
  const run = (args: readonly string[]) => runCommand({ command, args, env, timeoutMs: PROBE_TIMEOUT_MS, signal: input.options.signal });
  const missing = { version: null, meetsVersionFloor: false, signedIn: null, account: null };

  const versionRun = await run(["--version"]);
  if (versionRun.exit.error) return { installed: false, ...missing, error: `Could not run ${command}: ${versionRun.exit.error.message}` };
  const version = parseVersion(`${versionRun.stdout}\n${versionRun.stderr}`);
  if (versionRun.timedOut || versionRun.exit.code !== 0 || version === null) {
    return { installed: true, ...missing, version, error: versionRun.timedOut ? `${command} --version did not finish in time.` : `${command} --version did not report a version.` };
  }

  const statusRun = await run(input.statusArgs);
  const status = statusRun.timedOut || statusRun.exit.error ? { signedIn: null, account: null } : input.readStatus(statusRun);
  return { installed: true, version, meetsVersionFloor: meetsVersionFloor(version, input.versionFloor), ...status, error: null };
}
