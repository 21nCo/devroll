import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { validateDevFnConfig } from "../../src/config/index.js";
import { resolveInstanceIdentity } from "../../src/core/identity.js";
import { writeReceipt } from "../../src/core/runtime.js";
import { processBirthSignature } from "../../src/processes/index.js";

const mocks = vi.hoisted(() => ({ loadConfig: vi.fn(), gate: vi.fn(), upsert: vi.fn() }));
vi.mock("../../src/config/index.js", async (original) => ({
  ...await original<typeof import("../../src/config/index.js")>(), loadTrustedDevFnConfig: mocks.loadConfig,
}));
vi.mock("../../src/remote/command.js", () => ({ assertRemoteRouteOwnership: async () => async () => {} }));
vi.mock("../../src/remote/machines.js", () => ({ readRegisteredMachine: async () => ({ revision: "test-registration" }) }));
vi.mock("../../src/remote/source.js", () => ({ readRemoteSource: async () => {} }));
vi.mock("../../src/remote/freshness.js", () => ({ createFreshnessGate: mocks.gate }));
vi.mock("../../src/proxy/index.js", async (original) => ({
  ...await original<typeof import("../../src/proxy/index.js")>(),
  CaddyProxyController: class { async assertActivationReady() {} upsert = mocks.upsert; },
}));

it("publishes the replacement gate's socket when the first port is in another instance's routes", async () => {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "devroll-runner-retry-")));
  const originalArgv = process.argv;
  const originalConnected = Object.getOwnPropertyDescriptor(process, "connected");
  const once = process.once;
  const invocationId = "test-invocation";
  const listener = vi.spyOn(process, "once").mockImplementation(function (event, handler) {
    if (event === "message") queueMicrotask(() => handler(invocationId));
    else if (event !== "SIGINT" && event !== "SIGTERM" && event !== "SIGHUP") return once.call(process, event, handler);
    return process;
  });
  try {
    const root = path.join(directory, "checkout");
    const stateDir = path.join(directory, "state");
    const manifest = path.join(root, "devroll.config.json");
    await Promise.all([mkdir(root), mkdir(stateDir)]);
    const config = validateDevFnConfig({
      version: 1, project: { id: "test-project" }, ports: { app: {} },
      processes: { web: { adapter: "command", command: ["node", "preview.mjs"], ports: ["app"] } },
      hostnames: { web: { target: "app", tls: "internal" } },
      profiles: { default: { processes: ["web"], proxy: true,
        remote: { process: "web", port: "app", install: "frozen-lockfile" } } },
    });
    mocks.loadConfig.mockResolvedValue({ config });
    const { instanceId } = await resolveInstanceIdentity(config.project.id, root);
    const runtimeDir = path.join(root, ".devfn", "instances", instanceId);
    const now = new Date().toISOString();
    await mkdir(runtimeDir, { recursive: true });
    const first = { port: 49251, socketPath: "/tmp/devroll-gates-0/gate-abc123/http.sock", close: vi.fn(), setState: vi.fn() };
    const second = { port: 49252, socketPath: "/tmp/devroll-gates-0/gate-abc456/http.sock", close: vi.fn(), setState: vi.fn() };
    mocks.gate.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    mocks.upsert.mockRejectedValue(new Error("Stop before contacting the remote provider"));
    await Promise.all([
      writeFile(manifest, JSON.stringify(config)),
      writeFile(path.join(root, "package.json"), "{}"),
      writeFile(path.join(root, "package-lock.json"), "{}"),
      writeFile(path.join(stateDir, "proxy-routes.json"), JSON.stringify({ version: 1, routes: [{
        id: "other:web", instanceId: "other", hostname: "other.localhost", tls: "off",
        targetHost: "127.0.0.1", targetPort: first.port, updatedAt: now,
      }] })),
      writeReceipt({
        version: 1, projectId: config.project.id, instanceId, profile: "default", root, runtimeDir, stateDir,
        startedAt: now, updatedAt: now, invocationId, state: "starting",
        allocations: [], processes: [], services: [], routes: [], urls: {}, environmentOutputs: [],
        remote: { machine: "test-host", registration: "test-registration", manifest, operationId: "test-create",
          generation: 0, controller: { pid: process.pid, birthSignature: (await processBirthSignature(process.pid))!, startedAt: now } },
      }),
    ]);

    process.argv = [...originalArgv.slice(0, 2), root, manifest, stateDir, instanceId, "default", invocationId];
    Object.defineProperty(process, "connected", { configurable: true, value: true });
    await import("../../src/remote/runner.js");

    expect(first.close).toHaveBeenCalledOnce();
    expect(mocks.gate).toHaveBeenCalledTimes(2);
    expect(mocks.upsert).toHaveBeenCalledWith([expect.objectContaining({ remoteSocket: second.socketPath })], instanceId);
  } finally {
    process.argv = originalArgv;
    if (originalConnected) Object.defineProperty(process, "connected", originalConnected);
    else Reflect.deleteProperty(process, "connected");
    listener.mockRestore();
    await rm(directory, { recursive: true, force: true });
  }
});
