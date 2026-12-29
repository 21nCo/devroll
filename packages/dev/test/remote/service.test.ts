import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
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
    let current = running;
    const apply = vi.fn(async ({ generation }: { generation: number }) => {
      current = { ...running, generation };
      return current;
    });
    const input = {
      revision: "new", installChanged: true, current: running, generation: 1, operationId: "test-operation",
      spec, apply, status: async () => current, install: exec,
      begin: vi.fn(), save: async (next: service.RemoteSettings) => { settings = next; }, signal: new AbortController().signal,
    };
    await expect(service.reconcileRemoteService({ ...input, settings })).rejects.toThrow("Install interrupted");
    expect(settings).toMatchObject({ revision: "new", installPending: true });
    await expect(service.reconcileRemoteService({ ...input, revision: "old", installChanged: false, settings })).resolves.toMatchObject({ generation: 3 });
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

  it("retries the same install after losing its result", async () => {
    let settings: service.RemoteSettings | undefined;
    const install = vi.fn(async () => ({ reason: "exited", exitCode: 0 })).mockRejectedValueOnce(new Error("Install interrupted"));
    const options = {
      revision: "same-inputs", installChanged: true, current: running, generation: 1, operationId: "test-operation",
      spec, apply: vi.fn(async () => ({ ...running, generation: 2 })), status: async () => ({ ...running, generation: 2 }),
      install, begin: vi.fn(), save: async (next: service.RemoteSettings) => { settings = next; }, signal: new AbortController().signal,
    };
    await expect(service.reconcileRemoteService({ ...options, settings })).rejects.toThrow("Install interrupted");
    expect(settings).toMatchObject({ pending: true, installPending: true });
    await expect(service.reconcileRemoteService({ ...options, settings })).resolves.toMatchObject({ generation: 2 });
    expect(install).toHaveBeenCalledTimes(2);
    expect(settings).toEqual({ revision: "same-inputs" });
  });

  it.each(["timeout", "aborted"])("retries the same install after an %s result", async (reason) => {
    let settings: service.RemoteSettings | undefined;
    const install = vi.fn<Parameters<typeof service.reconcileRemoteService>[0]["install"]>(async () => ({ reason: "exited", exitCode: 0 }))
      .mockResolvedValueOnce({ reason, exitCode: null });
    const options = {
      revision: "same-inputs", installChanged: true, current: running, generation: 1, operationId: "test-operation",
      spec, apply: vi.fn(async () => ({ ...running, generation: 2 })), status: async () => ({ ...running, generation: 2 }),
      install, begin: vi.fn(), save: async (next: service.RemoteSettings) => { settings = next; }, signal: new AbortController().signal,
    };
    await expect(service.reconcileRemoteService({ ...options, settings })).rejects.toThrow("The frozen dependency install failed.");
    expect(settings).toMatchObject({ pending: true, installPending: true });
    await expect(service.reconcileRemoteService({ ...options, settings })).resolves.toMatchObject({ generation: 2 });
    expect(install).toHaveBeenCalledTimes(2);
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

  it("uses a new generation for changed service settings after an uncertain apply", async () => {
    let settings: service.RemoteSettings | undefined = { revision: "one" };
    const apply = vi.fn<Parameters<typeof service.reconcileRemoteService>[0]["apply"]>(async () => running).mockRejectedValueOnce(new Error("Service apply interrupted"));
    const options = {
      revision: "two", current: running, installChanged: false, generation: 1, operationId: "test-operation",
      spec, apply, status: async () => ({ ...running, generation: 3 }), install: vi.fn(), begin: vi.fn(),
      save: async (next: service.RemoteSettings) => { settings = next; }, signal: new AbortController().signal,
    };
    await expect(service.reconcileRemoteService({ ...options, settings })).rejects.toThrow("Service apply interrupted");
    apply.mockImplementationOnce(async (request) => {
      expect(request.generation).toBe(3);
      return { ...running, generation: 3 };
    });
    await expect(service.reconcileRemoteService({ ...options, settings, revision: "three" }))
      .resolves.toMatchObject({ generation: 3 });
  });

  it("retries a confirmed install failure when the acknowledged source changes", async () => {
    let settings: service.RemoteSettings | undefined;
    const install = vi.fn(async () => ({ reason: "exited", exitCode: 0 })).mockResolvedValueOnce({ reason: "exited", exitCode: 1 });
    const options = {
      revision: "same-settings", sourceDigest: "source-before", current: running, installChanged: true, generation: 1,
      operationId: "test-operation", spec, apply: vi.fn(async () => running), status: async () => ({ ...running, generation: 2 }),
      install, begin: vi.fn(), save: async (next: service.RemoteSettings) => { settings = next; }, signal: new AbortController().signal,
    };
    await expect(service.reconcileRemoteService({ ...options, settings })).rejects.toThrow("The frozen dependency install failed.");
    await expect(service.reconcileRemoteService({ ...options, settings, sourceDigest: "source-after" })).resolves.toMatchObject({ generation: 2 });
    expect(install).toHaveBeenCalledTimes(2);
  });

  it("returns control when a pending generation keeps reporting starting", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const shutdown = new AbortController();
    try {
      const starting = { ...running, state: "starting" as const };
      const apply = vi.fn();
      const result = service.reconcileRemoteService({
        revision: "old", settings: { revision: "old", pending: true, generation: 1 }, current: starting,
        installChanged: false, generation: 0, operationId: "test-operation", spec, apply, status: async () => starting,
        install: vi.fn(), begin: vi.fn(), save: vi.fn(), signal: shutdown.signal,
      }).catch((error: Error) => error.message);
      vi.setSystemTime(Date.now() + 46_000);
      expect(await result).toBe("The remote service is still starting.");
      expect(apply).not.toHaveBeenCalled();
    } finally {
      shutdown.abort();
      vi.useRealTimers();
    }
  });

  it("opens the forward during a supervisor probe without requiring an HTTP reply", async () => {
    const listener = createServer();
    const shutdown = new AbortController();
    listener.listen(0, "127.0.0.1");
    await once(listener, "listening");
    const connected = vi.fn();
    listener.on("connection", (socket) => { connected(); socket.resume(); });
    try {
      const { port } = listener.address() as AddressInfo;
      await expect(service.probeRemoteService(async () => running, { port, signal: shutdown.signal })).resolves.toEqual(running);
      await expect.poll(() => connected.mock.calls.length, { timeout: 750 }).toBe(1);
    } finally {
      shutdown.abort();
      await new Promise<void>((resolve) => listener.close(() => resolve()));
    }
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
