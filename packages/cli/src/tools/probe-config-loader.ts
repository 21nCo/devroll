import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  createProbefnError, ERROR_CODES, loadConfig, toErrorEnvelope, validateConfig, type ErrorEnvelope, type ProbefnConfig,
} from "@devroll/probe/contracts";
import { workspacePath } from "./workspace.js";

type ConfigReply = { ok: true; config: ProbefnConfig } | ErrorEnvelope;

export async function loadIsolatedProbeConfig(
  cwd: string,
  filename: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<ProbefnConfig> {
  signal.throwIfAborted();
  const child = fork(fileURLToPath(import.meta.url), [filename], {
    cwd, env, execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"],
    serialization: "advanced", signal, killSignal: "SIGKILL",
  });
  let reply: ConfigReply | undefined;
  let failure: Error | undefined;
  child.on("message", message => { reply ??= message as ConfigReply; });
  child.on("error", error => { failure ??= error; });
  // Reap the loader even when the request was canceled or the config threw.
  const status = await new Promise<number | null>(resolve => child.once("close", resolve));
  signal.throwIfAborted();
  if (status !== 0 || failure || !reply) {
    throw createProbefnError({ code: "E_CONFIG_INVALID", message: "The Probe configuration loader did not complete.", cause: failure });
  }
  if (!reply.ok) {
    const error = reply.error;
    throw createProbefnError({ ...error, code: ERROR_CODES.find(code => code === error.code) ?? "E_INTERNAL" });
  }
  return validateConfig(reply.config);
}

async function readConfigInChild(filename: string): Promise<ConfigReply> {
  try {
    const cwd = process.cwd();
    const canonical = await workspacePath(cwd, filename, "configPath", { kind: "file" });
    return { ok: true, config: await loadConfig(canonical, { cwd }) };
  } catch (error) {
    return toErrorEnvelope(error);
  }
}

if (process.send && process.argv[1] === fileURLToPath(import.meta.url)) {
  const reply = await readConfigInChild(process.argv[2] ?? "");
  try {
    // Once IPC has flushed, no handle opened by the configuration can keep the loader alive.
    process.send(reply, error => process.exit(error ? 1 : 0));
  } catch {
    process.exit(1);
  }
}
