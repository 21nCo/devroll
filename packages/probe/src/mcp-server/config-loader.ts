import { fork } from "node:child_process";
import { createRequire } from "node:module";
import { pathToFileURL, fileURLToPath } from "node:url";
import { configurationTrustMessage, readWorkspaceConfiguration } from "@devroll/dev/config";
import {
  createProbefnError, ERROR_CODES, loadConfig, toErrorEnvelope, validateConfig, type ErrorEnvelope, type ProbefnConfig,
} from "../contracts/index.js";

type ConfigReply = { ok: true; config: ProbefnConfig } | ErrorEnvelope;

export async function loadIsolatedProbeConfig(
  cwd: string,
  filename: string,
  expectedDigest: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<ProbefnConfig> {
  signal?.throwIfAborted();
  const entry = fileURLToPath(import.meta.url);
  const args = [cwd, filename, expectedDigest];
  const runner = entry.endsWith(".ts")
    ? fileURLToPath(new URL("lib/jiti-cli.mjs", pathToFileURL(createRequire(import.meta.url).resolve("jiti/package.json"))))
    : entry;
  const child = fork(runner, runner === entry ? args : [entry, ...args], {
    cwd, env, execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"],
    serialization: "advanced", signal, killSignal: "SIGKILL",
  });
  let reply: ConfigReply | undefined;
  let failure: Error | undefined;
  child.on("message", message => { reply ??= message as ConfigReply; });
  child.on("error", error => { failure ??= error; });
  // Reap the loader even when the request was canceled or the config threw.
  const status = await new Promise<number | null>(resolve => child.once("close", resolve));
  signal?.throwIfAborted();
  if (status !== 0 || failure || !reply) {
    throw createProbefnError({ code: "E_CONFIG_INVALID", message: "The Probe configuration loader did not complete.", cause: failure });
  }
  if (!reply.ok) {
    const error = reply.error;
    throw createProbefnError({ ...error, code: ERROR_CODES.find(code => code === error.code) ?? "E_INTERNAL" });
  }
  return validateConfig(reply.config);
}

async function readConfigInChild(cwd: string, filename: string, expectedDigest: string): Promise<ConfigReply> {
  try {
    const snapshot = await readWorkspaceConfiguration(cwd, filename, "configPath").catch(() => undefined);
    if (!snapshot || snapshot.path !== filename || snapshot.digest !== expectedDigest) {
      throw createProbefnError({ code: "E_CONFIG_UNTRUSTED", message: configurationTrustMessage(cwd, [{ path: filename }]) });
    }
    return { ok: true, config: await loadConfig(filename, { cwd, source: snapshot.bytes.toString("utf8") }) };
  } catch (error) {
    return toErrorEnvelope(error);
  }
}

if (process.send && process.argv[1] === fileURLToPath(import.meta.url)) {
  const [cwd, filename, expectedDigest] = process.argv.slice(2);
  if (!cwd || !filename || !expectedDigest) process.exit(1);
  const reply = await readConfigInChild(cwd, filename, expectedDigest);
  try {
    // Once IPC has flushed, no handle opened by the configuration can keep the loader alive.
    process.send(reply, error => process.exit(error ? 1 : 0));
  } catch {
    process.exit(1);
  }
}
