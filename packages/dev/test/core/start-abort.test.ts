import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { FilePortRegistry } from "../../src/ports/index.js";
import { validateDevFnConfig } from "../../src/config/index.js";
import { describe, expect, it, vi } from "vitest";

import { DevFnError, DevFnOrchestrator, readReceipt, resolveInstanceIdentity } from "../../src/core/index.js";
import * as openPorts from "../../src/core/open-ports.js";

const config = (health?: unknown) => validateDevFnConfig({ version: 1, project: { id: "start-abort-fixture" }, ports: { web: {} },
  processes: { web: { adapter: "command", command: [process.execPath, "-e", "setInterval(() => undefined, 1000)"], ports: ["web"], shutdownTimeoutMs: 1000, ...(health ? { health } : {}) } },
  profiles: { default: { processes: ["web"] } } });

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "devfn-start-abort-"));
  const stateDir = path.join(root, "state");
  await mkdir(stateDir, { mode: 0o700 });
  await writeFile(path.join(root, "devfn.config.json"), "{}");
  return { root, stateDir };
}
const interrupt = (signal: string) => new DevFnError("DEVFN_START_INTERRUPTED", `interrupted by ${signal}`, { signal });
const leases = async (stateDir: string) => (await new FilePortRegistry(path.join(stateDir, "registry.json")).read()).allocations.filter((item) => item.state !== "released");
const listening = validateDevFnConfig({ ...config(), ports: { web: { env: "PORT" } }, processes: { web: { ...config().processes!.web,
  command: [process.execPath, "-e", "require('node:http').createServer((_q, r) => r.end()).listen(Number(process.env.PORT), '127.0.0.1')"], health: { type: "http", port: "web", timeoutMs: 20_000 } } } });

async function checkReadyStart(
  options: { config: typeof listening; root: string; stateDir: string },
  check: () => Promise<void>,
) {
  const errors: unknown[] = [];
  try { await check(); }
  catch (error) { errors.push(error); }
  try { await expect(new DevFnOrchestrator().down(options)).resolves.toMatchObject({ state: "stopped" }); }
  catch (error) { errors.push(error); }
  if (errors.length > 1) throw new AggregateError(errors, "The check and stopping its process failed.", { cause: errors[0] });
  if (errors.length) throw errors[0];
}

describe("aborting a start", () => {
  it("fails with the abort reason, leaving no lease or receipt, when the signal fires before anything starts", async () => {
    const { root, stateDir } = await fixture();
    try {
      const controller = new AbortController();
      controller.abort(interrupt("SIGTERM"));
      await expect(new DevFnOrchestrator().up({ config: config(), root, stateDir, signal: controller.signal }))
        .rejects.toMatchObject({ code: "DEVFN_START_INTERRUPTED", details: { signal: "SIGTERM" } });
      expect(await leases(stateDir)).toEqual([]);
      const { instanceId } = await resolveInstanceIdentity("start-abort-fixture", root);
      expect(await readReceipt(config(), root, instanceId)).toBeNull();
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 30_000);

  it("ends a readiness wait at once with the deadline reason and a failed receipt", async () => {
    const { root, stateDir } = await fixture();
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new DevFnError("DEVFN_START_TIMEOUT", "deadline", { timeoutSeconds: 1 })), 1_000);
      const started = performance.now();
      const outcome = await new DevFnOrchestrator().up({ config: config({ type: "tcp", port: "web", timeoutMs: 120_000 }), root, stateDir, signal: controller.signal }).catch((error: unknown) => error);
      clearTimeout(timer);
      expect(performance.now() - started).toBeLessThan(10_000);
      expect(outcome).toMatchObject({ code: "DEVFN_START_TIMEOUT", details: { timeoutSeconds: 1, causeCode: "DEVFN_START_TIMEOUT", cleanup: { errors: [] } } });
      expect(await leases(stateDir)).toEqual([]);
      const { instanceId } = await resolveInstanceIdentity("start-abort-fixture", root);
      expect(await readReceipt(config(), root, instanceId)).toMatchObject({ state: "failed", error: { code: "DEVFN_START_TIMEOUT" } });
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 60_000);

  it.each(["DEVFN_START_TIMEOUT", "DEVFN_START_INTERRUPTED"] as const)("treats %s during the port check of a ready start by its reason", async (code) => {
    const { root, stateDir } = await fixture();
    const controller = new AbortController();
    const { instanceId } = await resolveInstanceIdentity("start-abort-fixture", root);
    const options = { config: listening, root, stateDir };
    let during: string | undefined;
    const spy = vi.spyOn(openPorts, "lifecyclePortWarnings").mockImplementation(async () => {
      during = (await readReceipt(listening, root, instanceId))?.state;
      controller.abort(new DevFnError(code, "test abort"));
      return ["test warning"];
    });
    try {
      await checkReadyStart(options, async () => {
        const orchestrator = new DevFnOrchestrator();
        const outcome = await orchestrator.up({ ...options, signal: controller.signal }).catch((error: unknown) => error);
        expect(during).toBe("ready");
        if (code === "DEVFN_START_TIMEOUT") {
          expect(outcome).toMatchObject({ state: "ready", warnings: ["test warning"] });
          await orchestrator.down(options);
        } else expect(outcome).toMatchObject({ code, details: { cleanup: { errors: [] } } });
        expect(await leases(stateDir)).toEqual([]);

        // A repeated start of a running project fails at an interrupt too, and leaves the project running.
        spy.mockResolvedValueOnce([]);
        await orchestrator.up(options);
        const repeated = new AbortController();
        spy.mockImplementation(async () => { repeated.abort(new DevFnError(code, "test abort")); return []; });
        const again = await orchestrator.up({ ...options, signal: repeated.signal }).catch((error: unknown) => error);
        expect(again).toMatchObject(code === "DEVFN_START_TIMEOUT" ? { alreadyRunning: true } : { code });
        spy.mockResolvedValue([]);
        expect(await orchestrator.status(options)).toMatchObject({ ok: true, state: "ready" });
      });
    } finally {
      spy.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("stops the ready process when a check fails", async () => {
    const { root, stateDir } = await fixture();
    const options = { config: listening, root, stateDir };
    const orchestrator = new DevFnOrchestrator();
    const failedCheck = new Error("test check failed after startup");
    try {
      await expect(checkReadyStart(options, async () => {
        await orchestrator.up(options);
        throw failedCheck;
      })).rejects.toBe(failedCheck);
      expect(await leases(stateDir)).toEqual([]);
      const { instanceId } = await resolveInstanceIdentity(listening.project.id, root);
      expect(await readReceipt(listening, root, instanceId)).toMatchObject({ state: "stopped" });
    } finally {
      await orchestrator.down(options);
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("keeps the failed check visible when stopping the process fails too", async () => {
    const failedCheck = new Error("test check failed");
    const failedStop = new Error("test stop failed");
    const down = vi.spyOn(DevFnOrchestrator.prototype, "down").mockRejectedValue(failedStop);
    try {
      const outcome = await checkReadyStart({ config: listening, root: "unused", stateDir: "unused" }, async () => { throw failedCheck; })
        .catch((error: unknown) => error);
      expect(outcome).toBeInstanceOf(AggregateError);
      expect(outcome).toMatchObject({ cause: failedCheck, errors: [failedCheck, expect.anything()] });
    } finally { down.mockRestore(); }
  });

  it("gives back the leases when the signal fires after they were taken and before anything started", async () => {
    const { root, stateDir } = await fixture();
    const controller = new AbortController();
    const original = FilePortRegistry.prototype.updateInvocation;
    const spy = vi.spyOn(FilePortRegistry.prototype, "updateInvocation").mockImplementation(async function (this: FilePortRegistry, ...args: Parameters<typeof original>) {
      await original.apply(this, args);
      if ((args[1] as { state?: string }).state === "starting") controller.abort(interrupt("SIGHUP"));
    });
    try {
      await expect(new DevFnOrchestrator().up({ config: config(), root, stateDir, signal: controller.signal }))
        .rejects.toMatchObject({ code: "DEVFN_START_INTERRUPTED", details: { signal: "SIGHUP" } });
      expect(await leases(stateDir)).toEqual([]);
      const { instanceId } = await resolveInstanceIdentity("start-abort-fixture", root);
      expect(await readReceipt(config(), root, instanceId)).toBeNull();
    } finally { spy.mockRestore(); await rm(root, { recursive: true, force: true }); }
  }, 30_000);

  it("records DEVFN_CANCELLED as the cause when a plain abort ends a readiness wait", async () => {
    const { root, stateDir } = await fixture();
    try {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 1_000);
      await expect(new DevFnOrchestrator().up({ config: config({ type: "tcp", port: "web", timeoutMs: 120_000 }), root, stateDir, signal: controller.signal }))
        .rejects.toMatchObject({ code: "DEVFN_START_FAILED", details: { causeCode: "DEVFN_CANCELLED" } });
      const { instanceId } = await resolveInstanceIdentity("start-abort-fixture", root);
      expect(await readReceipt(config(), root, instanceId)).toMatchObject({ state: "failed", error: { code: "DEVFN_CANCELLED" } });
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 60_000);

  it("keeps the plain cancellation code when the abort carries no start reason", async () => {
    const { root, stateDir } = await fixture();
    try {
      const controller = new AbortController();
      controller.abort();
      await expect(new DevFnOrchestrator().up({ config: config(), root, stateDir, signal: controller.signal })).rejects.toMatchObject({ code: "DEVFN_CANCELLED" });
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 30_000);
});
