import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

import { processGroupLeaderArgs, startedProcessBirthSignature } from "@devroll/dev/processes";

import { confirmGroupExit, signalOwnedGroup } from "./bounded-group.js";
import { spawnEnvironment } from "./environment.js";
import { errorMessage, ProcessCleanupError } from "./errors.js";

/** The outcome of one bounded child process run. */
export interface CommandResult { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string; timedOut: boolean; canceled: boolean; /** Raw bytes kept from each stream, before decoding. */ stdoutBytes?: number; stderrBytes?: number }

export interface CommandRunnerOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** The process group is terminated once this elapses; the result reports `timedOut`. */
  timeoutMs: number;
  /** Combined stdout and stderr bytes; exceeding it terminates the process group as a timeout. */
  maxOutputBytes: number;
  /** Aborting terminates the process group; the result reports `canceled`. */
  signal?: AbortSignal;
  stdin?: string;
  /** Called with the byte length of each stdout or stderr chunk the runner keeps, so a caller can enforce a live budget. */
  onOutput?: (bytes: number) => void;
}

/** Runs one command to completion. Harness adapters accept an injected runner so tests never spawn a real harness. */
export type CommandRunner = (command: string, args: string[], options: CommandRunnerOptions) => Promise<CommandResult>;

/** The termination grace applies to interruption only. Command exit immediately ends its group. */
export const runProcessGroup: CommandRunner = (command, args, options) => runBounded(command, args, options);

interface RawCapture {
  stdin: number | "ignore";
  append: (stream: "stdout" | "stderr", chunk: Buffer) => void;
  incomplete: () => void;
}

/** A descriptor-backed command with immediate interruption and caller-owned raw byte capture. */
export function runCapturedProcessGroup(command: string, args: string[], options: Omit<CommandRunnerOptions, "stdin" | "onOutput">, capture: RawCapture) {
  return runBounded(command, args, options, capture);
}

const runBounded = async (command: string, args: string[], options: CommandRunnerOptions, capture?: RawCapture) => new Promise<CommandResult>((resolve, reject) => {
  const { cwd, env, timeoutMs, maxOutputBytes, signal, stdin, onOutput } = options;
  if (signal?.aborted) { resolve({ code: null, signal: null, stdout: "", stderr: "", timedOut: false, canceled: true }); return; }
  if (typeof cwd !== "string" || !cwd || !env || typeof env !== "object" || Array.isArray(env) ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647 ||
      !Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1 ||
      (stdin !== undefined && typeof stdin !== "string") || (onOutput !== undefined && typeof onOutput !== "function") ||
      (signal !== undefined && !(signal instanceof AbortSignal))) throw new TypeError("Invalid bounded command options.");
  const environment = spawnEnvironment(env);
  if (typeof command !== "string" || !command || command.includes("\0") ||
      !Array.isArray(args) || args.some(arg => typeof arg !== "string" || arg.includes("\0")) ||
      Object.entries(environment).some(([name, value]) => !name || name.includes("=") || name.includes("\0") ||
        (value !== undefined && (typeof value !== "string" || value.includes("\0"))))) throw new TypeError("Invalid command or environment.");
  const argv = [...args];
  const windows = process.platform === "win32";
  const child = windows
    ? spawn(command, argv, { cwd, env: environment, windowsHide: true, stdio: [capture?.stdin ?? "pipe", "pipe", "pipe"] })
    : spawn(process.execPath, processGroupLeaderArgs, { cwd, env: spawnEnvironment({}), detached: true, stdio: [capture?.stdin ?? "pipe", "pipe", "pipe", "ipc"] });
  const pid = child.pid;
  let birth: string | undefined;
  let outcome: Pick<CommandResult, "code" | "signal"> | undefined;
  let interrupted = false;
  let forced = false;
  let exited = false;
  let settled = false;
  let escalation: NodeJS.Timeout | undefined;
  let drain: NodeJS.Timeout | undefined;
  let watchdog: NodeJS.Timeout | undefined;
  let cleanup: Promise<void> = Promise.resolve();
  let failure: unknown;
  let timedOut = false;
  let canceled = false;

  const timer = setTimeout(() => terminate("timeout"), timeoutMs);
  const onAbort = () => terminate("cancel");
  function disarm() {
    clearTimeout(timer);
    clearTimeout(escalation);
    signal?.removeEventListener("abort", onAbort);
  }
  function fail(error: unknown) {
    if (settled) return;
    settled = true;
    disarm();
    clearTimeout(drain);
    clearTimeout(watchdog);
    if (child.connected) child.disconnect();
    child.stdin?.destroy();
    child.stdout?.destroy();
    child.stderr?.destroy();
    reject(error);
  }
  function boundCleanup() {
    if (settled) return;
    watchdog ??= setTimeout(() => fail(new ProcessCleanupError(`Could not confirm command exit and pipe closure (PID ${pid}).`)), 7_000);
  }
  function failCleanup(error: unknown) {
    fail(new ProcessCleanupError(errorMessage(error), { cause: error }));
  }
  async function sendSignal(name: "SIGTERM" | "SIGKILL") {
    if (pid === undefined || exited || settled) return false;
    if (windows) {
      return child.exitCode === null && child.signalCode === null && child.kill(name);
    }
    if (!birth) return false;
    return signalOwnedGroup(child, pid, birth, name, () => !settled && !exited && (name === "SIGKILL" || !forced));
  }
  function force() {
    if (forced || exited || settled || (!windows && !birth)) return;
    forced = true;
    disarm();
    boundCleanup();
    void sendSignal("SIGKILL").catch(failCleanup);
  }
  function terminate(reason: "timeout" | "cancel") {
    timedOut ||= reason === "timeout";
    canceled ||= reason === "cancel";
    if (interrupted || forced || exited || settled) return;
    interrupted = true;
    boundCleanup();
    if (!windows && !birth) return; // No command can start until the identity read completes.
    if (capture) return force();
    void sendSignal("SIGTERM").then(sent => {
      if (sent && !forced && !exited && !settled) escalation = setTimeout(force, 1_000);
    }, failCleanup);
  }

  // One decoder per stream keeps a multi-byte UTF-8 character that is split across pipe chunks intact.
  const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
  let stdout = "";
  let stderr = "";
  let total = 0;
  const kept = { stdout: 0, stderr: 0 };
  const append = (target: "stdout" | "stderr", chunk: Buffer) => {
    total += chunk.length;
    if (capture) {
      try { capture.append(target, chunk); }
      catch (error) { failure = error ?? new Error("Capture failed."); }
      if (total > maxOutputBytes || failure !== undefined) { interrupted = true; force(); }
      return;
    }
    if (total > maxOutputBytes) { terminate("timeout"); return; }
    kept[target] += chunk.length;
    try { onOutput?.(chunk.length); }
    catch (error) { failure = error ?? new Error("Output callback failed."); force(); return; }
    if (target === "stdout") stdout += decoders.stdout.write(chunk); else stderr += decoders.stderr.write(chunk);
  };
  child.once("error", error => {
    if (windows && pid !== undefined && (interrupted || forced)) failCleanup(error);
    else fail(error);
  });
  if (pid === undefined) return; // The spawn error carries the original cause.
  const outputError = (error: Error) => {
    if (capture) { capture.incomplete(); interrupted = true; }
    else failure = error;
    force();
  };
  child.stdout!.once("error", outputError);
  child.stderr!.once("error", outputError);
  child.stdout!.on("data", (chunk: Buffer) => append("stdout", chunk));
  child.stderr!.on("data", (chunk: Buffer) => append("stderr", chunk));
  child.stdin?.on("error", () => { /* child may reject before consuming input */ });
  child.once("exit", (code, signal) => {
    exited = true;
    disarm();
    boundCleanup();
    if (capture) drain = setTimeout(() => {
      capture.incomplete();
      child.stdout!.destroy();
      child.stderr!.destroy();
    }, 1_000);
    if (windows || (interrupted && !outcome)) outcome = { code, signal };
    if (!windows && birth) {
      cleanup = confirmGroupExit(pid, birth);
      void cleanup.catch(failCleanup);
    }
  });
  child.once("close", () => {
    clearTimeout(drain);
    if (capture && (!child.stdout!.readableEnded || !child.stderr!.readableEnded)) capture.incomplete();
    void cleanup.then(() => {
      if (settled) return;
      if (failure !== undefined) return fail(failure);
      if (!outcome) return fail(new Error("Command exited without a confirmed result."));
      settled = true;
      disarm();
      clearTimeout(watchdog);
      stdout += decoders.stdout.end();
      stderr += decoders.stderr.end();
      resolve({ ...outcome, stdout, stderr, timedOut, canceled, stdoutBytes: kept.stdout, stderrBytes: kept.stderr });
    }, failCleanup);
  });
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();
  child.stdin?.end(stdin ?? "");
  if (windows) return;
  child.once("message", (message: Pick<CommandResult, "code" | "signal"> & { error?: NodeJS.ErrnoException }) => {
    if (message.error) return fail(Object.assign(new Error(message.error.message), message.error));
    outcome = { code: message.code, signal: message.signal };
    force();
  });
  void startedProcessBirthSignature(pid).then(signature => {
    if (settled || exited || child.pid !== pid || child.exitCode !== null || child.signalCode !== null) return;
    if (!signature) return fail(new Error(`Cannot verify command group PID ${pid}.`));
    birth = signature;
    if (interrupted || failure !== undefined) return force();
    child.send({ mode: "bounded", command, args: argv, env: environment, birthSignature: signature }, error => { if (error && !interrupted) fail(error); });
  }).catch(fail);
});
