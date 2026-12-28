import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { StringDecoder } from "node:string_decoder";

import { processGroupLeaderArgs, startedProcessBirthSignature, stopProcessGroup } from "@devroll/dev/processes";

import { spawnEnvironment } from "./environment.js";
import { assertNoBypassArgs, assertSupportedPlatform } from "./safety.js";
import { clip } from "./values.js";

export interface ProcessExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  /** Set on launch failure or when ownership and cleanup could not be confirmed. */
  readonly error: Error | null;
}

export interface AgentProcess {
  readonly pid: number | undefined;
  /** Whether the program started. False when it could not be found or run. */
  readonly started: Promise<boolean>;
  /** Resolves once the process has exited and all of its output was delivered. Never rejects. */
  readonly exited: Promise<ProcessExit>;
  write(text: string): Promise<void>;
  /** Writes `text`, if given, and closes the input. */
  endInput(text?: string): Promise<void>;
  /** Stops the whole process group and resolves when nothing of it remains. */
  stop(): Promise<void>;
  stderrTail(): string;
}

export interface SpawnAgentProcessInput {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  /** Names the process in error messages. */
  readonly label: string;
  /** How long the group gets to exit after SIGTERM before SIGKILL. */
  readonly stopTimeoutMs: number;
  readonly onLine: (line: string) => void;
}

export const DEFAULT_STOP_TIMEOUT_MS = 2_000;
const STDERR_TAIL_CHARS = 4_000;
const MAX_LINE_CHARS = 64 * 1024 * 1024;

/**
 * Starts a program under a dedicated group leader, so the program and everything it starts can
 * be stopped together, and reads its standard output line by line.
 */
export function spawnAgentProcess(input: SpawnAgentProcessInput): AgentProcess {
  assertSupportedPlatform();
  const args = [...input.args];
  // Joined free text is one value even when the prompt quotes an option.
  assertNoBypassArgs(args.filter(arg => !arg.startsWith("--append-system-prompt=") && !arg.startsWith("--instructions=")));
  const env = spawnEnvironment(input.env);
  const child = spawn(process.execPath, processGroupLeaderArgs, { cwd: input.cwd, env: spawnEnvironment({}), detached: true, stdio: ["pipe", "pipe", "pipe", "ipc"] });
  const pid = child.pid;
  const leaderUnreaped = () => pid !== undefined && child.pid === pid && child.exitCode === null && child.signalCode === null;
  // A signature read after reaping might already describe somebody else's process.
  const birth = pid === undefined ? undefined : startedProcessBirthSignature(pid).then(value => leaderUnreaped() ? value : undefined);
  let cleanup: Promise<void> | undefined;
  let cleanupFailed!: () => void;
  const stopGroup = () => cleanup ??= (async () => {
    if (pid === undefined) return;
    const birthSignature = await birth;
    await stopProcessGroup({ pid, birthSignature }, input.label, input.stopTimeoutMs, { ownGroup: { leaderUnreaped } });
  })().catch(error => {
    if (child.connected) child.disconnect();
    child.stdout!.destroy();
    child.stderr!.destroy();
    cleanupFailed();
    throw error;
  });

  const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
  let pending = "";
  let stderr = "";
  const deliver = (line: string) => {
    if (line.trim() === "") return;
    try { input.onLine(line); }
    catch { /* one unreadable line must not end the session */ }
  };
  child.stdout!.on("data", (chunk: Buffer) => {
    pending += decoders.stdout.write(chunk);
    let newline = pending.indexOf("\n");
    while (newline >= 0) {
      deliver(pending.slice(0, newline));
      pending = pending.slice(newline + 1);
      newline = pending.indexOf("\n");
    }
    if (pending.length > MAX_LINE_CHARS) pending = "";
  });
  child.stderr!.on("data", (chunk: Buffer) => { stderr = (stderr + decoders.stderr.write(chunk)).slice(-STDERR_TAIL_CHARS); });
  child.stdin!.on("error", () => { /* the process may exit before it reads its input */ });

  let outcome: ProcessExit | undefined;
  const finish = (exit: ProcessExit) => {
    outcome ??= exit;
    void stopGroup().catch(() => { /* exited and stop report this failure */ });
  };
  const failed = (error: Error) => finish({ code: null, signal: null, error });
  const started = new Promise<boolean>((resolve) => {
    child.once("error", () => resolve(false));
    child.once("exit", () => resolve(false));
    child.once("error", failed);
    child.on("message", (message: ProcessExit & { started?: boolean }) => {
      if (message.started) return resolve(true);
      if (message.error) return failed(Object.assign(new Error(message.error.message), message.error));
      finish({ code: message.code, signal: message.signal, error: null });
    });
  });
  void birth?.then(birthSignature => {
    if (cleanup || !leaderUnreaped()) return;
    if (!birthSignature) return failed(new Error(`Cannot verify command group PID ${pid}.`));
    child.send({ mode: "stream", command: input.command, args, env, birthSignature }, error => {
      if (error && !cleanup) failed(error);
    });
  }).catch(failed);
  const closed = new Promise<ProcessExit>((resolve) => {
    // Explicit IPC disconnect need not emit close. Cleanup failure still settles exited.
    cleanupFailed = () => resolve(outcome ?? { code: null, signal: null, error: null });
    child.once("exit", (code, signal) => finish({ code, signal, error: null }));
    child.once("close", (code, signal) => {
      deliver(pending + decoders.stdout.end());
      pending = "";
      resolve(outcome ?? { code, signal, error: null });
    });
  });

  const exited = closed.then(async (exit): Promise<ProcessExit> => {
    try { await stopGroup(); return exit; }
    catch (error) { return { ...exit, error: error instanceof Error ? error : new Error(String(error)) }; }
  });
  let stopping: Promise<void> | undefined;
  const stop = () => stopping ??= stopGroup().then(async () => { await closed; });

  const write = (text: string, end: boolean): Promise<void> => new Promise((resolve, reject) => {
    if (!child.stdin!.writable) { reject(new Error(`${input.label} is not accepting input.`)); return; }
    const done = (error?: Error | null) => { if (error) reject(error); else resolve(); };
    if (end) child.stdin!.end(text, done);
    else child.stdin!.write(text, done);
  });

  return {
    pid: child.pid,
    started,
    exited,
    write: (text) => write(text, false),
    endInput: (text = "") => write(text, true),
    stop,
    stderrTail: () => stderr,
  };
}

export interface CommandOutput {
  readonly exit: ProcessExit;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

/** Runs a short command to its end with no input. Used for version and sign-in checks. */
export async function runCommand(input: { readonly command: string; readonly args: readonly string[]; readonly env: Readonly<Record<string, string>>; readonly timeoutMs: number; readonly signal?: AbortSignal }): Promise<CommandOutput> {
  const lines: string[] = [];
  const child = spawnAgentProcess({ command: input.command, args: input.args, cwd: tmpdir(), env: input.env, label: input.command, stopTimeoutMs: 500, onLine: (line) => { lines.push(line); } });
  let timedOut = false;
  // A refused stop can leave a running process, so its exit cannot be the only way to settle the probe.
  let stopFailed!: (error: unknown) => void;
  const failure = new Promise<never>((_, reject) => { stopFailed = reject; });
  const halt = () => { void child.stop().catch(stopFailed); };
  const timer = setTimeout(() => { timedOut = true; halt(); }, input.timeoutMs);
  input.signal?.addEventListener("abort", halt, { once: true });
  if (input.signal?.aborted) halt();
  try {
    void child.endInput().catch(() => { /* a program that never reads input is fine */ });
    const exit = await Promise.race([child.exited, failure]);
    await child.stop();
    return { exit, stdout: lines.join("\n"), stderr: child.stderrTail(), timedOut };
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", halt);
  }
}

/** Why a process ended, for a `session.ended` or `turn.completed` error. */
export function describeExit(label: string, exit: ProcessExit, stderr: string): string {
  if (exit.error && (exit.code !== null || exit.signal !== null)) return exit.error.message;
  if (exit.error) return `Could not start ${label}: ${exit.error.message}`;
  const how = exit.signal ? `was stopped by ${exit.signal}` : `exited with code ${exit.code ?? "unknown"}`;
  const detail = clip(stderr, 500);
  return detail ? `${label} ${how}: ${detail}` : `${label} ${how}.`;
}
