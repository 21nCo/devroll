import { checkedLimits } from "./cli-parser.js";
import { eventQueue } from "./cli-queue.js";
import { HarnessError } from "./errors.js";
import type { ProcessExit } from "./process.js";
import {
  buildCliLaunch, cliEnvironment, createCliParser, type CliEvent, type HomeInput,
  type Launch, type LaunchInput, type Limits, type Platform, type Result,
} from "./protocol.js";

export type OwnerProof = { id: string; platform: Platform };
export type StartSpec = {
  launch: Launch;
  env: Readonly<Record<string, string>>;
  stdout: (bytes: Uint8Array) => void;
  stderr: (bytes: Uint8Array) => void;
  signal: AbortSignal;
};
export type Prepared = {
  proof: OwnerProof;
  authorize: () => Promise<void>;
  exited: Promise<ProcessExit>;
  stop: () => Promise<void>;
  drained: Promise<"empty" | "unknown">;
};
export type ProcessOwner = {
  platform: Platform;
  supports: (mode: "argv" | "stdin") => boolean;
  prepare: (spec: StartSpec) => Promise<Prepared>;
};
export type OwnedOptions = {
  input: LaunchInput;
  home: HomeInput;
  owner: ProcessOwner;
  persistAndCheck: (proof: OwnerProof) => Promise<void>;
  limits?: Partial<Limits>;
  signal?: AbortSignal;
  timeoutMs: number;
  stopTimeoutMs: number;
};
export type OwnedTurn = {
  events: AsyncIterable<CliEvent>;
  result: Promise<Result>;
  cancel: () => Promise<void>;
};

type StopReason = "aborted" | "protocol" | "overflow" | "exit" | "owner-unknown";

function invalid(): never {
  throw new HarnessError("HARNESSFN_INVALID_OPTION", "Invalid owned CLI turn options.");
}

function validTimeout(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0 && value <= 2_147_483_647;
}

/** The host alone can acquire, release or stop a process tree. */
export function startOwnedTurn(options: OwnedOptions): OwnedTurn {
  if (!options?.input || !options.home) invalid();
  const { input, home, owner, persistAndCheck, signal, timeoutMs, stopTimeoutMs } = options;
  const { kind, platform, delivery } = input;
  if (!owner || owner.platform !== platform || typeof owner.prepare !== "function" || typeof owner.supports !== "function") {
    throw new HarnessError("HARNESSFN_UNSUPPORTED_PLATFORM", "A matching CLI process owner is required.");
  }
  if (home.kind !== kind || home.platform !== platform || typeof persistAndCheck !== "function" ||
      !validTimeout(timeoutMs) || !validTimeout(stopTimeoutMs) ||
      (signal !== undefined && !(signal instanceof AbortSignal))) invalid();
  const limits = checkedLimits(options.limits);
  const launch = Object.freeze(buildCliLaunch(input));
  const env = Object.freeze(cliEnvironment(home));
  let supported: boolean;
  try {
    supported = owner.supports(delivery);
  } catch {
    invalid();
  }
  if (supported !== true) invalid();

  const controller = new AbortController();
  const queue = eventQueue(limits, abort);
  const parser = createCliParser({ kind, limits, emit: queue.offer });
  let resolve!: (result: Result) => void;
  const result = new Promise<Result>((done) => { resolve = done; });
  const finished = result.then(() => {});
  let prepared: Prepared | undefined;
  let phase: "gated" | "authorizing" | "running" = "gated";
  let exit: ProcessExit | null = null;
  let parsed: Result | undefined;
  let joined = false;
  let stopping: StopReason | undefined;
  let stopState: "idle" | "pending" | "done" = "idle";
  let settled = false;
  let teardown: ReturnType<typeof setTimeout> | undefined;
  const deadline = setTimeout(abort, timeoutMs);

  function complete(outcome: Result): void {
    if (settled) return;
    settled = true;
    clearTimeout(deadline);
    clearTimeout(teardown);
    signal?.removeEventListener("abort", abort);
    queue.end();
    resolve(outcome);
  }

  function finishIfReady(): void {
    if (!joined || settled) return;
    if (stopping) {
      if (stopState !== "done") return;
      const status = stopping === "owner-unknown" ? "unknown" : stopping === "aborted" ? "cancelled" : "failed";
      complete({ status, reason: stopping, exit });
    } else if (phase === "running" && parsed) {
      complete(parsed);
    }
  }

  function boundTeardown(): void {
    if (teardown !== undefined || settled) return;
    clearTimeout(deadline);
    teardown = setTimeout(() => {
      requestStop("owner-unknown");
      complete({ status: "unknown", reason: "owner-unknown", exit });
    }, stopTimeoutMs);
  }

  async function stop(handle: Prepared): Promise<void> {
    try {
      await handle.stop();
    } catch {
      stopping = "owner-unknown";
    }
    stopState = "done";
    finishIfReady();
  }

  function requestStop(reason: StopReason): void {
    if (!stopping || reason === "owner-unknown") stopping = reason;
    boundTeardown();
    controller.abort();
    // A late prepare still needs a stop, even after an unknown result has been delivered.
    if (prepared && stopState === "idle") {
      stopState = "pending";
      void stop(prepared);
    }
  }

  function abort(): void {
    if (!settled) requestStop("aborted");
  }

  function stdout(bytes: Uint8Array): void {
    if (stopping || settled || exit) return;
    if (phase === "gated") return requestStop("protocol");
    try {
      parser.push(bytes);
    } catch {
      return requestStop("protocol");
    }
    if (parser.failure) requestStop(parser.failure);
  }

  async function observeExit(handle: Prepared): Promise<void> {
    try {
      const value = await handle.exited;
      if (settled) return;
      if (!value || typeof value !== "object") return requestStop("owner-unknown");
      exit = value;
      boundTeardown();
      if (phase === "gated" && !stopping) requestStop("exit");
      parsed = parser.finish(exit, stopping === "aborted");
      if (parser.failure) requestStop(parser.failure);
    } catch {
      requestStop("owner-unknown");
    }
  }

  async function observeDrain(handle: Prepared): Promise<void> {
    try {
      if (await handle.drained !== "empty") requestStop("owner-unknown");
    } catch {
      requestStop("owner-unknown");
    }
  }

  async function join(handle: Prepared): Promise<void> {
    await Promise.all([observeExit(handle), observeDrain(handle)]);
    joined = true;
    finishIfReady();
  }

  async function start(): Promise<void> {
    let handle: Prepared;
    try {
      handle = await owner.prepare({
        launch, env, stdout, signal: controller.signal,
        // There is no diagnostic channel in Result. Retain no provider stderr.
        stderr() {},
      });
    } catch {
      // A rejected prepare accounts for any partial acquisition itself.
      complete(stopping === "aborted" ? { status: "cancelled", reason: "aborted", exit: null }
        : { status: "failed", reason: stopping ?? "exit", exit: null });
      return;
    }
    prepared = handle;
    void join(handle);
    if (stopping) return requestStop(stopping);
    try {
      const { id, platform: proofPlatform } = handle.proof ?? {};
      if (proofPlatform !== platform || typeof id !== "string" || !id.trim() || id.includes("\0") ||
          typeof handle.authorize !== "function" || typeof handle.stop !== "function") {
        return requestStop("owner-unknown");
      }
      await persistAndCheck(Object.freeze({ id, platform }));
    } catch {
      return requestStop("protocol");
    }
    if (stopping || settled) return;
    if (signal?.aborted) return abort();
    phase = "authorizing";
    try {
      await handle.authorize();
      phase = "running";
      finishIfReady();
    } catch {
      requestStop("exit");
    }
  }

  if (signal?.aborted) complete({ status: "cancelled", reason: "aborted", exit: null });
  else {
    signal?.addEventListener("abort", abort, { once: true });
    void start();
  }
  return { events: queue.events, result, cancel: () => { abort(); return finished; } };
}
