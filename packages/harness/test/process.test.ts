import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import { startedProcessBirthSignature, stopProcessGroup } from "@devroll/dev/processes";
import { afterEach, describe, expect, it, vi } from "vitest";

import { runCommand, spawnAgentProcess } from "../src/process.js";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));
vi.mock("@devroll/dev/processes", () => ({ processGroupLeaderArgs: ["test-wrapper"], startedProcessBirthSignature: vi.fn(), stopProcessGroup: vi.fn() }));

const options = { command: "test-cli", args: [], cwd: "/test", env: {}, label: "test", stopTimeoutMs: 2_000, onLine: vi.fn() };

function fixture() {
  const child = Object.assign(new EventEmitter(), {
    pid: 123, send: vi.fn(), exitCode: null as number | null, signalCode: null,
    stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(),
  });
  vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>);
  return child;
}

afterEach(() => { vi.resetAllMocks(); });

describe.skipIf(process.platform === "win32")("streaming process ownership", () => {
  it("passes the captured identity and waits for both cleanup and output", async () => {
    const child = fixture();
    vi.mocked(startedProcessBirthSignature).mockResolvedValue("test-birth");
    const processGroup = spawnAgentProcess(options);
    const stop = processGroup.stop();
    expect(processGroup.stop()).toBe(stop);
    let stopped = false;
    void stop.then(() => { stopped = true; });
    await vi.waitFor(() => expect(stopProcessGroup).toHaveBeenCalledOnce());
    const [owner, , grace, control] = vi.mocked(stopProcessGroup).mock.calls[0];
    expect(owner).toEqual({ pid: child.pid, birthSignature: "test-birth" });
    expect(grace).toBe(2_000);
    expect(control?.ownGroup?.leaderUnreaped()).toBe(true);
    child.exitCode = 0;
    child.emit("exit", 0, null);
    expect(control?.ownGroup?.leaderUnreaped()).toBe(false);
    await Promise.resolve();
    expect(stopped).toBe(false);
    child.stdout.write("last line");
    child.emit("close", 0, null);
    await stop;
    expect(options.onLine).toHaveBeenCalledWith("last line");
    expect(stopProcessGroup).toHaveBeenCalledOnce();
  });

  it("discards a birth read that finished after reaping and surfaces unverified cleanup", async () => {
    const child = fixture();
    vi.mocked(startedProcessBirthSignature).mockResolvedValue("test-reused");
    const failure = Object.assign(new Error("test-unverified"), { code: "DEVFN_PROCESS_IDENTITY_UNVERIFIED" });
    vi.mocked(stopProcessGroup).mockRejectedValue(failure);
    const group = spawnAgentProcess(options);
    child.exitCode = 0;
    child.emit("exit", 0, null);
    child.emit("close", 0, null);
    await expect(group.exited).resolves.toMatchObject({ error: failure });
    await expect(group.stop()).rejects.toBe(failure);
    expect(vi.mocked(stopProcessGroup).mock.calls[0][0].birthSignature).toBeUndefined();
  });

  it("surfaces a refused probe stop without waiting forever for a live process", async () => {
    fixture();
    vi.mocked(startedProcessBirthSignature).mockResolvedValue("test-birth");
    vi.mocked(stopProcessGroup).mockRejectedValue(new Error("test-unverified"));
    await expect(runCommand({ ...options, timeoutMs: 1 })).rejects.toThrow("test-unverified");
  });

  it("refuses a bypass flag from a custom adapter before spawning", () => {
    expect(() => spawnAgentProcess({ ...options, args: ["--dangerously-skip-permissions"] }))
      .toThrowError(expect.objectContaining({ code: "HARNESSFN_BYPASS_REFUSED" }));
    expect(spawn).not.toHaveBeenCalled();
  });
});
