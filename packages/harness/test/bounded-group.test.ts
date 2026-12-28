import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import { processGroupStatus, processIdentityStatus, startedProcessBirthSignature } from "@devroll/dev/processes";
import { afterEach, describe, expect, it, vi } from "vitest";

import { confirmGroupExit, signalOwnedGroup } from "../src/bounded-group.js";
import { runProcessGroup } from "../src/bounded-process.js";
import { ProcessCleanupError } from "../src/errors.js";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));
vi.mock("@devroll/dev/processes", () => ({ processGroupLeaderArgs: ["test-wrapper"], processGroupStatus: vi.fn(), processIdentityStatus: vi.fn(), startedProcessBirthSignature: vi.fn() }));

const pid = 123;
const child = { pid, exitCode: null, signalCode: null } as ChildProcess;
const birth = "test-birth";
const active = () => true;
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("bounded process ownership", () => {
  it("rechecks a matching group before escalation and refuses a reused PID", async () => {
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    vi.mocked(processIdentityStatus).mockResolvedValueOnce("running").mockResolvedValueOnce("identity-mismatch");
    await signalOwnedGroup(child, pid, birth, "SIGTERM", active);
    await signalOwnedGroup(child, pid, birth, "SIGKILL", active);
    expect(processIdentityStatus).toHaveBeenCalledTimes(2);
    expect(processIdentityStatus).toHaveBeenLastCalledWith(pid, birth);
    expect(kill.mock.calls).toEqual([[-pid, "SIGTERM"]]);
  });

  it("does not signal a gone group, a missing birth signature or a stale handle", async () => {
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    vi.mocked(processIdentityStatus).mockResolvedValueOnce("exited").mockResolvedValueOnce("running").mockResolvedValueOnce("unverified");
    vi.mocked(processGroupStatus).mockResolvedValueOnce("exited");
    await signalOwnedGroup(child, pid, birth, "SIGKILL", active);
    await confirmGroupExit(pid, birth);
    await expect(signalOwnedGroup(child, pid, undefined, "SIGTERM", active)).rejects.toThrow(String(pid));
    await expect(signalOwnedGroup({ ...child, exitCode: 0 } as ChildProcess, pid, birth, "SIGKILL", active)).rejects.toThrow(String(pid));
    await expect(signalOwnedGroup(child, pid, birth, "SIGTERM", active)).rejects.toThrow(String(pid));
    expect(kill).not.toHaveBeenCalled();
  });

  it("withdraws an in-flight signal if cleanup became final during the identity check", async () => {
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    vi.mocked(processIdentityStatus).mockResolvedValueOnce("running");
    let live = true;
    const sending = signalOwnedGroup(child, pid, birth, "SIGTERM", () => live);
    live = false;
    await sending;
    expect(kill).not.toHaveBeenCalled();
  });

  it("propagates a genuine cleanup failure", async () => {
    vi.spyOn(process, "kill").mockImplementation(() => { throw Object.assign(new Error("test-refusal"), { code: "EPERM" }); });
    vi.mocked(processIdentityStatus).mockResolvedValueOnce("running");
    await expect(signalOwnedGroup(child, pid, birth, "SIGKILL", active)).rejects.toMatchObject({ code: "EPERM" });
  });
});

describe.skipIf(process.platform === "win32")("bounded command cleanup", () => {
  const options = { cwd: "/test", env: {}, timeoutMs: 5000, maxOutputBytes: 20 };

  function fixture(pid: number | undefined) {
    const leader = Object.assign(new EventEmitter(), {
      pid, exitCode: null, signalCode: null, send: vi.fn(), disconnect: vi.fn(), connected: true,
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    });
    vi.mocked(spawn).mockReturnValueOnce(leader as unknown as ReturnType<typeof spawn>);
    return leader;
  }

  it("never signals or reads a PID after a launch failure", async () => {
    const leader = fixture(undefined);
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    const result = runProcessGroup("test-cli", [], options);
    leader.emit("error", new Error("test-spawn-error"));
    await expect(result).rejects.toThrow("test-spawn-error");
    expect(startedProcessBirthSignature).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
  });

  it("rejects a successful command when the group cannot be cleaned up", async () => {
    const leader = fixture(pid);
    vi.mocked(startedProcessBirthSignature).mockResolvedValueOnce(birth);
    vi.mocked(processIdentityStatus).mockResolvedValueOnce("running");
    vi.spyOn(process, "kill").mockImplementation(() => { throw Object.assign(new Error("test-refusal"), { code: "EPERM" }); });
    leader.send.mockImplementationOnce(() => leader.emit("message", { code: 0, signal: null }));
    const result = runProcessGroup("test-cli", [], options);
    await expect(result).rejects.toBeInstanceOf(ProcessCleanupError);
    await expect(result).rejects.toMatchObject({ cause: { code: "EPERM" } });
    expect(leader.disconnect).toHaveBeenCalledOnce();
  });

  it("marks failure to confirm group exit as a cleanup error", async () => {
    const leader = fixture(pid);
    vi.mocked(startedProcessBirthSignature).mockResolvedValueOnce(birth);
    vi.mocked(processGroupStatus).mockRejectedValueOnce(new Error("test-unconfirmed-exit"));
    leader.send.mockImplementationOnce(() => {
      leader.emit("exit", 0, null);
      leader.emit("close", 0, null);
    });
    await expect(runProcessGroup("test-cli", [], options)).rejects.toBeInstanceOf(ProcessCleanupError);
  });

  it("does not launch a command when the leader identity is missing", async () => {
    const leader = fixture(pid);
    vi.mocked(startedProcessBirthSignature).mockResolvedValueOnce(undefined);
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    await expect(runProcessGroup("test-cli", [], options)).rejects.toThrow(String(pid));
    expect(leader.send).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
  });
});
