import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

import { forceProcessGroupMembers, stopProcessGroup } from "../../src/processes/group.js";
import type { ProcessIdentityStatus } from "../../src/processes/identity.js";

const identity = vi.hoisted(() => ({
  processBirthSignature: vi.fn(),
  processIdentityStatus: vi.fn(),
  processGroupStatus: vi.fn(),
}));
vi.mock("../../src/processes/identity.js", () => identity);
const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (importOriginal) => ({ ...await importOriginal<typeof import("node:child_process")>(), spawn }));

const owner = { pid: 2_147_483_600, birthSignature: "test-start" };
const member = { pid: owner.pid - 1, birthSignature: "test-member-start" };
const stop = async (record: { pid: number; birthSignature?: string } = owner) => await stopProcessGroup(record, "test process", 0);

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe.skipIf(process.platform === "win32")("verified process group stop", () => {
  it.each(["exited", "identity-mismatch"] as const)("accepts a %s group without signalling its PID", async (status) => {
    identity.processGroupStatus.mockResolvedValue(status);
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    await expect(stop()).resolves.toBeUndefined();
    expect(kill).not.toHaveBeenCalled();
  });

  it("retains an old live owner with no birth identity", async () => {
    identity.processGroupStatus.mockResolvedValue("unverified");
    identity.processIdentityStatus.mockResolvedValue("unverified");
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    await expect(stop({ pid: owner.pid })).rejects.toMatchObject({
      code: "DEVFN_PROCESS_IDENTITY_UNVERIFIED",
      message: expect.stringContaining(`PID ${owner.pid}`),
      details: { pid: owner.pid },
    });
    expect(identity.processBirthSignature).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
  });

  it("will not signal a leaderless group on the strength of a reaped child handle", async () => {
    identity.processGroupStatus.mockResolvedValue("unverified");
    identity.processIdentityStatus.mockResolvedValue("exited");
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    await expect(stopProcessGroup(owner, "test process", 0, { ownGroup: { leaderUnreaped: () => false } })).rejects.toMatchObject({
      code: "DEVFN_PROCESS_IDENTITY_UNVERIFIED",
      message: expect.stringContaining(`processes remain in its process group ${owner.pid}`),
    });
    expect(kill).not.toHaveBeenCalled();
  });

  it("rechecks the leader after taking the snapshot, before the first signal", async () => {
    identity.processGroupStatus.mockResolvedValueOnce("running").mockResolvedValue("identity-mismatch");
    identity.processIdentityStatus.mockResolvedValueOnce("running").mockResolvedValue("identity-mismatch");
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    await expect(stop()).resolves.toBeUndefined();
    expect(kill).not.toHaveBeenCalled();
  });

  it.each(["exited", "identity-mismatch", "unverified"] as const)("does not force a group when its leader changes to %s", async (status) => {
    let current: ProcessIdentityStatus = "running";
    identity.processIdentityStatus.mockImplementation(async () => current);
    identity.processGroupStatus.mockImplementation(async () => current);
    const kill = vi.spyOn(process, "kill").mockImplementation((_pid, signal) => {
      expect(signal).toBe("SIGTERM");
      current = status;
      return true;
    });
    if (status === "unverified") {
      await expect(stop()).rejects.toMatchObject({ code: "DEVFN_PROCESS_IDENTITY_UNVERIFIED" });
    } else {
      await expect(stop()).resolves.toBeUndefined();
    }
    expect(kill.mock.calls).toEqual([[-owner.pid, "SIGTERM"]]);
  });

  it("refuses the second signal if the PID is reused after the last group poll", async () => {
    identity.processGroupStatus.mockResolvedValue("running");
    identity.processIdentityStatus.mockResolvedValueOnce("running").mockResolvedValueOnce("running").mockResolvedValue("identity-mismatch");
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    await expect(stop()).resolves.toBeUndefined();
    expect(kill.mock.calls).toEqual([[-owner.pid, "SIGTERM"]]);
  });

  it("forces a matching leader, and returns only when its group is confirmed gone", async () => {
    let current: ProcessIdentityStatus = "running";
    identity.processIdentityStatus.mockImplementation(async () => current);
    identity.processGroupStatus.mockImplementation(async () => current);
    const kill = vi.spyOn(process, "kill").mockImplementation((_pid, signal) => {
      if (signal === "SIGKILL") current = "exited";
      return true;
    });
    await expect(stop()).resolves.toBeUndefined();
    expect(kill.mock.calls).toEqual([[-owner.pid, "SIGTERM"], [-owner.pid, "SIGKILL"]]);
    expect(identity.processIdentityStatus).toHaveBeenLastCalledWith(owner.pid, owner.birthSignature, undefined);
    expect(identity.processGroupStatus).toHaveBeenCalledTimes(3);
    expect(current).toBe("exited");
  });
});

describe.skipIf(process.platform !== "win32")("verified Windows tree stop", () => {
  it("rechecks ownership before forced taskkill after a refused graceful request", async () => {
    let current: ProcessIdentityStatus = "running";
    identity.processGroupStatus.mockImplementation(async () => current);
    identity.processIdentityStatus.mockImplementation(async () => current);
    spawn.mockImplementation((_file, argv: string[]) => {
      const result = new EventEmitter();
      const force = argv.includes("/F");
      queueMicrotask(() => {
        if (force) current = "exited";
        result.emit("exit", force ? 0 : 1);
      });
      return result;
    });
    await expect(stop()).resolves.toBeUndefined();
    expect(spawn.mock.calls.map(([, argv]) => argv)).toEqual([
      ["/pid", String(owner.pid), "/T"], ["/pid", String(owner.pid), "/T", "/F"],
    ]);
    expect(identity.processIdentityStatus).toHaveBeenCalledTimes(4);
  });

  it("does not report a failed tree stop as successful when the leader disappears", async () => {
    let current: ProcessIdentityStatus = "running";
    identity.processGroupStatus.mockImplementation(async () => current);
    identity.processIdentityStatus.mockImplementation(async () => current);
    spawn.mockImplementation(() => {
      const result = new EventEmitter();
      queueMicrotask(() => { current = "exited"; result.emit("exit", 1); });
      return result;
    });
    await expect(stop()).rejects.toMatchObject({ code: "DEVFN_PROCESS_STOP_FAILED" });
    expect(spawn).toHaveBeenCalledOnce();
  });
});

describe("verified member stop", () => {
  it.each(["running", "exited", "identity-mismatch", "unverified"] as const)("signals only a matching member (%s)", async (status) => {
    identity.processIdentityStatus.mockResolvedValue(status);
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    await forceProcessGroupMembers([member]);
    expect(identity.processIdentityStatus).toHaveBeenCalledWith(member.pid, member.birthSignature);
    expect(kill.mock.calls).toEqual(status === "running" ? [[member.pid, "SIGKILL"]] : []);
  });
});
