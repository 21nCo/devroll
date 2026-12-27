import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { startOwnedTurn, type OwnedOptions, type OwnerProof, type Prepared, type StartSpec } from "../src/owned.js";
import type { ProcessExit } from "../src/process.js";
import { buildCliLaunch, type Platform } from "../src/protocol.js";
import { createFakeAgentCli, type FakeAgentCli } from "../src/testing.js";

vi.mock("../src/process.js", () => { throw new Error("Owned turns imported the session process driver"); });
vi.mock("node:child_process", () => { throw new Error("Owned turns imported child_process"); });

const clean: ProcessExit = { code: 0, signal: null, error: null };
const success = { type: "turn.completed" };
const session = { type: "thread.started", thread_id: "test-thread" };
const invalid = expect.objectContaining({ code: "HARNESSFN_INVALID_OPTION" });
const unsupported = expect.objectContaining({ code: "HARNESSFN_UNSUPPORTED_PLATFORM" });
const tick = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => { vi.useFakeTimers(); });
// The shared test helpers start sessions, so they import the process driver this file forbids.
const fakeClis: FakeAgentCli[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const cli of fakeClis.splice(0)) cli.cleanup();
});

function fixture(platform: Platform = "linux") {
  const exited = Promise.withResolvers<ProcessExit>();
  const drained = Promise.withResolvers<"empty" | "unknown">();
  const proof: OwnerProof = { id: "test-owner", platform };
  const authorize = vi.fn(async () => {});
  const stop = vi.fn(async () => {});
  const handle: Prepared = { proof, authorize, stop, exited: exited.promise, drained: drained.promise };
  const prepare = vi.fn<(spec: StartSpec) => Promise<Prepared>>(async () => handle);
  const supports = vi.fn<OwnedOptions["owner"]["supports"]>(() => true);
  const persistAndCheck = vi.fn<OwnedOptions["persistAndCheck"]>(async () => {});
  const controller = new AbortController();
  const options: OwnedOptions = {
    input: {
      kind: "codex", permission: "read-only", platform, cwd: platform === "win32" ? "C:\\work tree" : "/work",
      homeKey: "test-home", cwdKey: "test-work", version: "codex-cli 0.162.1", prompt: "test prompt", delivery: "stdin",
    },
    home: { kind: "codex", platform, home: null, source: { PATH: "bin", ANTHROPIC_API_KEY: "test-api-key" } },
    owner: { platform, supports, prepare }, persistAndCheck, signal: controller.signal, timeoutMs: 100, stopTimeoutMs: 20,
  };
  const spec = () => prepare.mock.calls[0][0];
  const write = (text: string) => spec().stdout(Buffer.from(text));
  const emit = (record: unknown) => write(JSON.stringify(record) + "\n");
  function finish() {
    exited.resolve(clean);
    drained.resolve("empty");
  }
  async function run() {
    const turn = startOwnedTurn(options);
    await tick();
    return turn;
  }
  return { options, controller, handle, supports, prepare, persistAndCheck, authorize, stop, exited, drained, spec, write, emit, finish, run };
}

describe("owned admission", () => {
  it.each([
    { timeoutMs: 0 }, { stopTimeoutMs: 2 ** 31 }, { timeoutMs: 1.5 }, { limits: { queueEvents: 0 } },
    { signal: {} }, { persistAndCheck: null },
  ])("refuses invalid options before preparing %j", (overrides) => {
    const f = fixture();
    expect(() => startOwnedTurn({ ...f.options, ...overrides } as OwnedOptions)).toThrowError(invalid);
    expect(f.prepare).not.toHaveBeenCalled();
  });

  it("checks home, version, permission and delivery before preparing", () => {
    const { options, supports, prepare } = fixture();
    for (const home of [{ ...options.home, platform: "darwin" }, { ...options.home, kind: "claude-code" }] as const) {
      expect(() => startOwnedTurn({ ...options, home })).toThrowError(invalid);
    }
    const input = { ...options.input, version: "0.162.0" };
    expect(() => startOwnedTurn({ ...options, input })).toThrowError(invalid);
    expect(() => startOwnedTurn({ ...options, input: { ...options.input, model: "bypassPermissions" } }))
      .toThrowError(expect.objectContaining({ code: "HARNESSFN_BYPASS_REFUSED" }));
    supports.mockReturnValue(false);
    expect(() => startOwnedTurn(options)).toThrowError(invalid);
    expect(supports).toHaveBeenCalledWith("stdin");
    expect(prepare).not.toHaveBeenCalled();
  });

  it("never prepares a pre-aborted turn", async () => {
    const f = fixture();
    f.controller.abort();
    expect(await startOwnedTurn(f.options).result).toEqual({ status: "cancelled", reason: "aborted", exit: null });
    expect(f.prepare).not.toHaveBeenCalled();
  });

  it("waits for persistence, then authorizes once and joins exit and drain without a reader", async () => {
    const f = fixture("darwin");
    const steps = [{ raw: session }, { raw: success }];
    const cli = createFakeAgentCli({ kind: "codex", script: { turns: [steps] } });
    fakeClis.push(cli);
    const gate = Promise.withResolvers<void>();
    f.persistAndCheck.mockReturnValue(gate.promise);
    const turn = await f.run();
    expect(f.prepare).toHaveBeenCalledOnce();
    expect(f.spec().launch).toMatchObject({ stdin: "test prompt", executable: "codex" });
    expect(f.spec().env).toEqual({ PATH: "bin" });
    expect(f.persistAndCheck).toHaveBeenCalledWith(f.handle.proof);
    expect(f.authorize).not.toHaveBeenCalled();
    f.handle.proof.id = "changed";
    expect(f.persistAndCheck.mock.calls[0][0].id).toBe("test-owner");
    gate.resolve();
    await tick();
    expect(f.authorize).toHaveBeenCalledOnce();
    for (const step of steps) f.emit(step.raw);
    f.spec().stderr(Buffer.alloc(8192, 65));
    const completed = vi.fn();
    void turn.result.then(completed);
    f.exited.resolve(clean);
    await tick();
    expect(completed).not.toHaveBeenCalled();
    f.drained.resolve("empty");
    expect(await turn.result).toEqual({ status: "completed", reason: "ok", exit: clean });
    expect((await Array.fromAsync(turn.events)).map((event) => event.type)).toEqual(["session", "provider.event"]);
    await turn.cancel();
    expect(f.stop).not.toHaveBeenCalled();
    expect(cli.invocations()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reports prepare rejection without starting or leaking diagnostics", async () => {
    const f = fixture();
    f.prepare.mockRejectedValue(new Error("test acquisition failure"));
    expect(await startOwnedTurn(f.options).result).toEqual({ status: "failed", reason: "exit", exit: null });
    expect(f.persistAndCheck).not.toHaveBeenCalled();
    expect(f.authorize).not.toHaveBeenCalled();
  });

  it("refuses output before release even when persistence succeeds later", async () => {
    const f = fixture();
    const gate = Promise.withResolvers<void>();
    f.persistAndCheck.mockReturnValue(gate.promise);
    const turn = await f.run();
    f.emit(success);
    expect(f.stop).toHaveBeenCalledOnce();
    gate.resolve();
    f.finish();
    expect((await turn.result).reason).toBe("protocol");
    expect(f.authorize).not.toHaveBeenCalled();
    expect(await Array.fromAsync(turn.events)).toEqual([]);
  });

  it.each([{ platform: "darwin" }, { id: "" }])("refuses an unverified proof %j", async (patch) => {
    const f = fixture();
    Object.assign(f.handle.proof, patch);
    const turn = await f.run();
    expect(f.persistAndCheck).not.toHaveBeenCalled();
    expect(f.authorize).not.toHaveBeenCalled();
    expect(f.stop).toHaveBeenCalledOnce();
    f.finish();
    expect((await turn.result).reason).toBe("owner-unknown");
  });

  it.each(["persist", "authorize"])("stops the gate when %s fails", async (stage) => {
    const f = fixture();
    const refusal = new Error("test refusal");
    if (stage === "persist") f.persistAndCheck.mockRejectedValue(refusal);
    else f.authorize.mockRejectedValue(refusal);
    const turn = await f.run();
    expect(f.authorize).toHaveBeenCalledTimes(stage === "persist" ? 0 : 1);
    expect(f.stop).toHaveBeenCalledOnce();
    f.finish();
    expect(await turn.result).toEqual({ status: "failed", reason: stage === "persist" ? "protocol" : "exit", exit: clean });
  });
});

describe("owned cancellation and teardown", () => {
  it.each([false, true])("stops a late preparation once, past deadline %s", async (late) => {
    const f = fixture();
    const gate = Promise.withResolvers<Prepared>();
    f.prepare.mockReturnValue(gate.promise);
    const turn = await f.run();
    const cancellation = turn.cancel();
    f.controller.abort();
    expect(f.spec().signal.aborted).toBe(true);
    if (late) {
      await vi.advanceTimersByTimeAsync(20);
      expect(await turn.result).toEqual({ status: "unknown", reason: "owner-unknown", exit: null });
    }
    gate.resolve(f.handle);
    await tick();
    expect(f.authorize).not.toHaveBeenCalled();
    expect(f.stop).toHaveBeenCalledOnce();
    f.finish();
    await cancellation;
    expect((await turn.result).status).toBe(late ? "unknown" : "cancelled");
  });

  it("rechecks cancellation after persistence and never releases a stopped gate", async () => {
    const f = fixture();
    const gate = Promise.withResolvers<void>();
    f.persistAndCheck.mockReturnValue(gate.promise);
    const turn = await f.run();
    gate.resolve();
    f.controller.abort();
    await tick();
    expect(f.authorize).not.toHaveBeenCalled();
    expect(f.stop).toHaveBeenCalledOnce();
    f.finish();
    expect((await turn.result).reason).toBe("aborted");
  });

  it("cancels on reader return and ignores late output", async () => {
    const f = fixture();
    const turn = await f.run();
    const reader = turn.events[Symbol.asyncIterator]();
    const pending = reader.next();
    await reader.return!();
    expect((await pending).done).toBe(true);
    f.write("bad\n");
    expect(f.stop).toHaveBeenCalledOnce();
    f.finish();
    expect((await turn.result).status).toBe("cancelled");
  });

  it("keeps simultaneous terminal output, exit and abort cancelled after a proven drain", async () => {
    const f = fixture();
    const turn = await f.run();
    f.emit(success);
    f.finish();
    f.controller.abort();
    await Promise.all([turn.cancel(), turn.cancel()]);
    expect(await turn.result).toEqual({ status: "cancelled", reason: "aborted", exit: clean });
    expect(f.stop).toHaveBeenCalledOnce();
  });

  it("times out during authorization and does not wait for the stalled release", async () => {
    const f = fixture();
    const gate = Promise.withResolvers<void>();
    f.authorize.mockReturnValue(gate.promise);
    const turn = await f.run();
    await vi.advanceTimersByTimeAsync(100);
    expect(f.stop).toHaveBeenCalledOnce();
    expect(f.spec().signal.aborted).toBe(true);
    f.finish();
    expect((await turn.result).status).toBe("cancelled");
    gate.resolve();
    await tick();
    expect(f.stop).toHaveBeenCalledOnce();
  });

  it.each(["stop", "exit", "drain", "unknown"])("keeps ownership unknown on %s failure", async (fault) => {
    const f = fixture();
    const failure = new Error("test teardown failure");
    if (fault === "stop") f.stop.mockRejectedValue(failure);
    const turn = await f.run();
    f.emit(success);
    f.controller.abort();
    if (fault === "exit") f.exited.reject(failure);
    else f.exited.resolve(clean);
    if (fault === "drain") f.drained.reject(failure);
    else f.drained.resolve(fault === "unknown" ? "unknown" : "empty");
    expect(await turn.result).toMatchObject({ status: "unknown", reason: "owner-unknown" });
    expect(f.stop).toHaveBeenCalledOnce();
  });

  it.each(["stop", "exit", "drain"])("bounds the wait for %s and never revises unknown", async (pending) => {
    const f = fixture();
    const stopped = Promise.withResolvers<void>();
    if (pending === "stop") f.stop.mockReturnValue(stopped.promise);
    const turn = await f.run();
    f.emit(success);
    if (pending !== "drain") f.controller.abort();
    if (pending !== "exit") f.exited.resolve(clean);
    if (pending !== "drain") f.drained.resolve("empty");
    const completed = vi.fn();
    void turn.result.then(completed);
    await tick();
    await vi.advanceTimersByTimeAsync(19);
    expect(completed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await turn.result).toMatchObject({ status: "unknown", reason: "owner-unknown" });
    f.finish();
    stopped.resolve();
    await tick();
    expect(completed).toHaveBeenCalledOnce();
    expect(f.stop).toHaveBeenCalledOnce();
  });
});

describe("owned parser completion", () => {
  it.each(["\n", ""])("stops on overflow and reserves a failure with final delimiter %j", async (delimiter) => {
    const f = fixture();
    f.options.limits = { queueEvents: 1 };
    const turn = await f.run();
    f.emit(session);
    f.write(JSON.stringify(success) + delimiter);
    f.finish();
    expect(await turn.result).toEqual({ status: "failed", reason: "overflow", exit: clean });
    expect(f.stop).toHaveBeenCalledOnce();
    expect(await Array.fromAsync(turn.events)).toEqual([{ type: "session", payload: { sessionId: "test-thread" } }]);
  });

  it("does not convert a protocol stop into cancellation or parse its suffix", async () => {
    const f = fixture();
    const turn = await f.run();
    f.write("bad\n");
    expect(f.stop).toHaveBeenCalledOnce();
    f.controller.abort();
    f.emit(success);
    f.finish();
    expect((await turn.result).reason).toBe("protocol");
    expect(await Array.fromAsync(turn.events)).toEqual([]);
  });
});

describe("owned platform qualification", () => {
  it("has no default Windows owner and rejects mismatched or incomplete owners before prepare", () => {
    const { options, prepare, supports } = fixture("win32");
    for (const owner of [undefined, { ...options.owner, platform: "linux" }, { platform: "win32", prepare }]) {
      expect(() => startOwnedTurn({ ...options, owner } as OwnedOptions)).toThrowError(unsupported);
    }
    expect(supports).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
  });

  it("refuses an unknown platform even when the owner claims to support it", () => {
    const { options, prepare } = fixture("other" as Platform);
    expect(() => startOwnedTurn(options)).toThrowError(unsupported);
    expect(prepare).not.toHaveBeenCalled();
  });

  it.each(["C:\\work tree\\日\\", "\\\\server\\share\\work tree"])(
    "preserves shell-free arguments for an explicit Windows owner in %s", async (cwd) => {
      const f = fixture("win32");
      const prompt = 'say "hello" & echo %PATH% \\';
      f.options.input = { ...f.options.input, cwd, delivery: "argv", prompt };
      f.options.home = {
        ...f.options.home, home: "C:\\test home",
        source: { Path: "bin", SystemRoot: "system", codeX_home: "ambient", Temp: "temp" },
      };
      const launch = buildCliLaunch(f.options.input);
      expect(launch.args).toEqual(["exec", "--json", "-C", cwd, "--sandbox", "read-only", "--", prompt]);
      const turn = await f.run();
      expect(f.supports).toHaveBeenCalledWith("argv");
      expect(f.spec().launch).toEqual(launch);
      expect(f.spec().env).toEqual({ Path: "bin", SystemRoot: "system", Temp: "temp", CODEX_HOME: "C:\\test home" });
      expect(f.persistAndCheck).toHaveBeenCalledWith({ platform: "win32", id: "test-owner" });
      expect(f.authorize).toHaveBeenCalledOnce();
      f.emit(success);
      f.finish();
      expect((await turn.result).status).toBe("completed");
    },
  );

  it("refuses drive-relative paths and conflicting environment names before Windows preparation", () => {
    const { options, prepare } = fixture("win32");
    for (const cwd of ["C:work", "\\work", "/work", "\\\\server"]) {
      expect(() => startOwnedTurn({ ...options, input: { ...options.input, cwd } })).toThrowError(invalid);
    }
    const home = { ...options.home, source: { Path: "bin", PATH: "other" } };
    expect(() => startOwnedTurn({ ...options, home })).toThrowError(invalid);
    expect(prepare).not.toHaveBeenCalled();
  });
});
