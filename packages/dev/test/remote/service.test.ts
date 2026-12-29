import { describe, expect, it, vi } from "vitest";
import * as service from "../../src/remote/service.js";

const bootId = "test-boot";
const running = { bootId, generation: 1, state: "running" as const };
const spec = { port: 3000, argv: ["node", "app.js"] as const, cwd: "." };

describe("remote service reconciliation", () => {
  it("writes install intent before exec and reinstalls after a failed lockfile change is reverted", async () => {
    let settings: service.RemoteSettings | undefined = { revision: "old" };
    const exec = vi.fn(async () => {
      expect(settings?.installPending).toBe(true);
      return { reason: "exited", exitCode: 0 };
    }).mockRejectedValueOnce(new Error("Install interrupted"));
    const apply = vi.fn(async () => ({ ...running, generation: 2 }));
    const input = {
      revision: "new", installChanged: true, current: running, generation: 1, operationId: "test-operation",
      spec, apply, status: async () => ({ ...running, generation: 2 }), install: exec,
      begin: vi.fn(), save: async (next: service.RemoteSettings) => { settings = next; }, signal: new AbortController().signal,
    };
    await expect(service.reconcileRemoteService({ ...input, settings })).rejects.toThrow("Install interrupted");
    expect(settings).toMatchObject({ revision: "new", installPending: true });
    await expect(service.reconcileRemoteService({ ...input, revision: "old", installChanged: false, settings })).resolves.toMatchObject({ generation: 2 });
    expect(exec).toHaveBeenCalledTimes(2);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(settings).toEqual({ revision: "old" });
  });

  it("waits past RunFn's startup limit and observes the same pending generation", async () => {
    vi.useFakeTimers();
    try {
      const starting = { ...running, state: "starting" as const };
      const apply = vi.fn();
      const started = Date.now();
      const result = service.reconcileRemoteService({
        revision: "old", settings: { revision: "old", pending: true, generation: 1 }, current: starting,
        installChanged: false, generation: 0, operationId: "test-operation", spec, apply,
        status: async () => Date.now() - started < 36_000 ? starting : running,
        install: vi.fn(), begin: vi.fn(), save: vi.fn(), signal: new AbortController().signal,
      });
      await vi.advanceTimersByTimeAsync(36_000);
      await expect(result).resolves.toEqual(running);
      expect(apply).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it("waits for explicit up instead of repeating a failed install on the same inputs", async () => {
    let settings: service.RemoteSettings | undefined;
    const install = vi.fn(async () => ({ reason: "exited", exitCode: 1 }));
    const options = {
      revision: "same-inputs", installChanged: true, current: running, generation: 1, operationId: "test-operation",
      installAuthorization: "initial-up", spec, apply: vi.fn(), status: vi.fn(), install, begin: vi.fn(),
      save: async (next: service.RemoteSettings) => { settings = next; }, signal: new AbortController().signal,
    };
    await expect(service.reconcileRemoteService({ ...options, settings })).rejects.toThrow("The frozen dependency install failed.");
    await expect(service.reconcileRemoteService({ ...options, settings })).rejects.toThrow("The frozen dependency install failed.");
    expect(install).toHaveBeenCalledTimes(1);
    await expect(service.reconcileRemoteService({ ...options, settings, installAuthorization: "second-up" }))
      .rejects.toThrow("The frozen dependency install failed.");
    expect(install).toHaveBeenCalledTimes(2);
  });

  it("uses the supervisor for transport liveness and bounds a lost SSH connection", async () => {
    vi.useFakeTimers();
    try {
      await expect(service.probeRemoteService(async () => running)).resolves.toEqual(running);
      const failed = expect(service.probeRemoteService(() => new Promise(() => {}))).rejects.toThrow("did not answer");
      await vi.advanceTimersByTimeAsync(3_900);
      await failed;
    } finally { vi.useRealTimers(); }
  });
});
