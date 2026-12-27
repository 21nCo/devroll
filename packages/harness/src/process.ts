import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { StringDecoder } from "node:string_decoder";

import { ProcessError, stopProcessGroup } from "@devroll/dev/processes";

import { clip } from "./values.js";

export interface ProcessExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  /** Set when the program could not be started at all. */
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
 * Starts a program as the leader of its own process group, so the program and everything it starts can
 * be stopped together, and reads its standard output line by line.
 */
export function spawnAgentProcess(input: SpawnAgentProcessInput): AgentProcess {
  const child = spawn(input.command, [...input.args], { cwd: input.cwd, env: { ...input.env }, detached: true, stdio: ["pipe", "pipe", "pipe"] });
  const leaderUnreaped = () => child.pid !== undefined && child.exitCode === null && child.signalCode === null;

  let stopping: Promise<void> | null = null;
  const stop = (): Promise<void> => stopping ??= (async () => {
    const pid = child.pid;
    if (pid === undefined) return;
    try {
      await stopProcessGroup({ pid }, input.label, input.stopTimeoutMs, { ownGroup: { leaderUnreaped } });
    } catch (error) {
      // A group ID is not reused while a member remains. A live process under this ID that is not our
      // unreaped child therefore belongs to someone else, and our group is gone.
      if (error instanceof ProcessError && error.code === "DEVFN_PROCESS_IDENTITY_UNVERIFIED" && !leaderUnreaped()) return;
      throw error;
    }
  })();

  const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
  let pending = "";
  let stderr = "";
  const deliver = (line: string) => {
    if (line.trim() === "") return;
    try { input.onLine(line); }
    catch { /* one unreadable line must not end the session */ }
  };
  child.stdout.on("data", (chunk: Buffer) => {
    pending += decoders.stdout.write(chunk);
    let newline = pending.indexOf("\n");
    while (newline >= 0) {
      deliver(pending.slice(0, newline));
      pending = pending.slice(newline + 1);
      newline = pending.indexOf("\n");
    }
    if (pending.length > MAX_LINE_CHARS) pending = "";
  });
  child.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + decoders.stderr.write(chunk)).slice(-STDERR_TAIL_CHARS); });
  child.stdin.on("error", () => { /* the process may exit before it reads its input */ });

  const started = new Promise<boolean>((resolve) => {
    child.once("spawn", () => { resolve(true); });
    child.once("error", () => { resolve(false); });
  });
  const exited = new Promise<ProcessExit>((resolve) => {
    child.once("error", (error) => { if (child.pid === undefined) resolve({ code: null, signal: null, error }); });
    // Whatever the leader started must not outlive it, and its open pipes would hold "close" back.
    child.once("exit", () => { void stop().catch(() => { /* reported to whoever calls stop() */ }); });
    child.once("close", (code, signal) => {
      deliver(pending + decoders.stdout.end());
      pending = "";
      resolve({ code, signal, error: null });
    });
  });

  const write = (text: string, end: boolean): Promise<void> => new Promise((resolve, reject) => {
    if (!child.stdin.writable) { reject(new Error(`${input.label} is not accepting input.`)); return; }
    const done = (error?: Error | null) => { if (error) reject(error); else resolve(); };
    if (end) child.stdin.end(text, done);
    else child.stdin.write(text, done);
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
  const halt = () => { void child.stop().catch(() => { /* the exit below still reports what happened */ }); };
  const timer = setTimeout(() => { timedOut = true; halt(); }, input.timeoutMs);
  input.signal?.addEventListener("abort", halt, { once: true });
  if (input.signal?.aborted) halt();
  await child.endInput().catch(() => { /* a program that never reads input is fine */ });
  const exit = await child.exited;
  clearTimeout(timer);
  input.signal?.removeEventListener("abort", halt);
  return { exit, stdout: lines.join("\n"), stderr: child.stderrTail(), timedOut };
}

/** Why a process ended, for a `session.ended` or `turn.completed` error. */
export function describeExit(label: string, exit: ProcessExit, stderr: string): string {
  if (exit.error) return `Could not start ${label}: ${exit.error.message}`;
  const how = exit.signal ? `was stopped by ${exit.signal}` : `exited with code ${exit.code ?? "unknown"}`;
  const detail = clip(stderr, 500);
  return detail ? `${label} ${how}: ${detail}` : `${label} ${how}.`;
}
