import { spawn } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { caddyRootCertificatePath, PortRegistryError } from "../../src/ports/index.js";
import { matchesProcessIdentity, processBirthSignature } from "../../src/processes/index.js";
import { describeSupervisorLauncher, ensureProxySupervisor, proxySupervisionStatus, readSupervisorRecord, runProxySupervisor } from "../../src/proxy/index.js";

import { generateSelfSignedCert } from "./attach-fixture.js";
import { fixtureProcess, signalFixtureProcess } from "../../test-support/child-processes.mjs";
import { route, stopChild, supervisionFixture, waitFor, writeRoutes } from "./supervision-fixture.js";

const { cleanups, stateDirectory, spawnFixture, startSupervisor, fakeController } = supervisionFixture();
const signalReason = "Supervisor received SIGTERM and stopped.";

describe("supervisor record of its own end", () => {
  it("logs each Caddy process exit and records the signal that stopped the supervisor", async () => {
    const stateDir = await stateDirectory();
    await writeRoutes(stateDir, [route]);
    let controller: ReturnType<ReturnType<typeof fakeController>> | undefined;
    const create = fakeController(stateDir);
    const { abort, running } = startSupervisor(stateDir, {
      createController: (onStarted) => (controller = create(onStarted)),
      pollMs: 20, backoffBaseMs: 10, abortReason: () => signalReason,
    });
    await waitFor(async () => controller?.children.length === 1 && (await readSupervisorRecord(stateDir))?.state === "watching");
    const first = controller!.children[0]!;
    await stopChild(first);
    const logPath = path.join(stateDir, "caddy.log");
    expect(await readFile(logPath, "utf8")).toContain(`"msg":"Caddy process exited","pid":${first.pid},"code":null,"signal":"SIGKILL"`);
    await waitFor(async () => controller!.children.length === 2 && (await readSupervisorRecord(stateDir))?.state === "watching");
    abort.abort();
    await running;
    expect(await readSupervisorRecord(stateDir)).toMatchObject({ state: "stopped", reason: signalReason });

    // Caddy is left running when the supervisor stops. A later exit cannot recreate the log.
    const remaining = controller!.children[1]!;
    expect(remaining.exitCode).toBeNull();
    expect(remaining.signalCode).toBeNull();
    await rm(logPath);
    await stopChild(remaining);
    await expect(readFile(logPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reports a supervisor that died without recording a stop", async () => {
    const stateDir = await stateDirectory();
    const child = spawnFixture();
    const birthSignature = await processBirthSignature(child.pid!);
    const startedAt = new Date().toISOString();
    await writeFile(path.join(stateDir, "proxy-supervisor.json"), JSON.stringify({ pid: child.pid, birthSignature, startedAt, state: "watching", updatedAt: startedAt, heartbeatAt: startedAt, events: [] }));
    expect((await proxySupervisionStatus(stateDir)).supervisor).toBe("watching");
    await stopChild(child);
    const status = await proxySupervisionStatus(stateDir);
    expect(status.supervisor).toBe("not-running");
    expect(status.reason).toMatch(new RegExp(`pid ${child.pid} is gone and recorded no stop.*SIGKILL`));
  });

  it("records an abort that arrives during the restart backoff", async () => {
    const stateDir = await stateDirectory();
    await writeRoutes(stateDir, [route]);
    const { abort, running } = startSupervisor(stateDir, {
      createController: () => ({ async restartIfStopped() { throw new Error("no Caddy"); }, async whileRoutingLocked<T>(action: () => Promise<T>) { return await action(); } }),
      pollMs: 20, backoffBaseMs: 60_000, abortReason: () => signalReason,
    });
    await waitFor(async () => (await readSupervisorRecord(stateDir))?.state === "restarting");
    abort.abort();
    await running;
    expect(await readSupervisorRecord(stateDir)).toMatchObject({
      state: "stopped",
      reason: signalReason,
      events: [{ detail: "No live DevFn Caddy is recorded." }],
    });
  });

  it("records the launcher ancestry of a supervisor it starts", async () => {
    const stateDir = await stateDirectory();
    const pid = await ensureProxySupervisor(stateDir, { command: process.execPath, args: ["-e", "setTimeout(() => {}, 15000)"] });
    const record = (await readSupervisorRecord(stateDir))!;
    if (pid !== undefined && record?.pid === pid) {
      cleanups.push(async () => {
        const originalIsRunning = () => matchesProcessIdentity(pid, record.birthSignature, record.startedAt);
        if (!record.birthSignature || !await originalIsRunning()) return;
        try { process.kill(pid, "SIGKILL"); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
        await waitFor(async () => !await originalIsRunning());
      });
    }
    expect(pid).toBeGreaterThan(0);
    expect(record).toMatchObject({ pid, state: "watching", launcher: { pid: process.pid, cwd: process.cwd() } });
    // ps may be missing on a minimal image; each fact is recorded only when it was read.
    if (record.launcher!.ppid !== undefined) expect(record.launcher!.ppid).toBe(process.ppid);
    if (record.launcher!.pgid !== undefined) expect(record.launcher!.pgid).not.toBe(pid);
    // Only the executable name is kept, never an argument.
    expect(record.launcher!.command).not.toContain("=");
  });

  it.skipIf(process.platform === "win32")("replaces a running supervisor of an older version and keeps one of this version", async () => {
    const stateDir = await stateDirectory();
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: process.platform !== "win32", stdio: "ignore" });
    cleanups.push(async () => { await stopChild(child); });
    const older = (await fixtureProcess(child))!;
    const now = new Date().toISOString();
    const event = { at: now, pid: 1, code: 1, signal: null, detail: "earlier" };
    await writeFile(path.join(stateDir, "proxy-supervisor.json"), JSON.stringify({ pid: older.pid, birthSignature: older.birthSignature, startedAt: now, state: "watching", updatedAt: now, events: [event] }));
    const command = { command: process.execPath, args: ["-e", "setTimeout(() => {}, 15000)"] };
    // Started from here, Caddy would use another certificate authority than the running one.
    const authority = await generateSelfSignedCert("authority.localhost", stateDir, true);
    const admin = http.createServer((_request, response) => { response.end(JSON.stringify({ root_certificate: authority.cert })); });
    await new Promise<void>((resolve) => admin.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => { admin.closeAllConnections(); await new Promise<void>((resolve) => admin.close(() => resolve())); });
    const env = { ...process.env, XDG_DATA_HOME: path.join(stateDir, "data") };
    await writeFile(path.join(stateDir, "proxy-owner.json"), JSON.stringify({ pid: process.pid, protocol: 1, ports: { adminPort: (admin.address() as AddressInfo).port, httpPort: 1, httpsPort: 2 } }));
    expect(await ensureProxySupervisor(stateDir, command, env)).toBe(older.pid);
    await mkdir(path.dirname(caddyRootCertificatePath(env)), { recursive: true });
    await writeFile(caddyRootCertificatePath(env), authority.cert);
    const pid = (await ensureProxySupervisor(stateDir, command, env))!;
    const record = (await readSupervisorRecord(stateDir))!;
    cleanups.push(async () => { await signalFixtureProcess(record, "SIGKILL", true); });
    expect(pid).not.toBe(older.pid);
    expect(record).toMatchObject({ pid, protocol: 2, events: [event] });
    expect(await matchesProcessIdentity(older.pid, older.birthSignature)).toBe(false);
    expect(await ensureProxySupervisor(stateDir, command)).toBe(pid);
  });

  it("gives a supervisor the data directory of the folder it was started from, not of the state directory", async () => {
    const stateDir = await stateDirectory();
    const file = path.join(stateDir, "seen");
    const command = { command: process.execPath, args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(file)}, process.env.XDG_DATA_HOME); setTimeout(() => {}, 15000)`] };
    await ensureProxySupervisor(stateDir, command, { ...process.env, XDG_DATA_HOME: "data" });
    const record = (await readSupervisorRecord(stateDir))!;
    cleanups.push(async () => { await signalFixtureProcess(record, "SIGKILL", true); });
    await waitFor(async () => await readFile(file, "utf8").then((seen) => seen !== "", () => false));
    expect(await readFile(file, "utf8")).toBe(path.resolve("data"));
  });

  it.each([false, true])("preserves launcher metadata when the startup lock times out = %s", async (timesOut) => {
    const stateDir = await stateDirectory();
    const launcher = { pid: process.ppid, command: "test-launcher" };
    const birthSignature = await processBirthSignature(process.pid);
    const startedAt = new Date().toISOString();
    await runProxySupervisor(stateDir, {
      createController: () => ({
        async restartIfStopped() { throw new Error("no Caddy"); },
        async whileRoutingLocked<T>(action: () => Promise<T>) {
          if (!await readSupervisorRecord(stateDir)) {
            await writeFile(path.join(stateDir, "proxy-supervisor.json"), JSON.stringify({
              pid: process.pid, birthSignature, startedAt, state: "watching", updatedAt: startedAt, launcher, events: [],
            }));
            if (timesOut) throw new PortRegistryError("DEVFN_REGISTRY_LOCK_TIMEOUT", "test lock timeout");
          }
          return await action();
        },
      }),
    });
    expect(await readSupervisorRecord(stateDir)).toMatchObject({ state: "stopped", launcher });
  });

  it("keeps writing heartbeats while the Caddy restart waits for the routing lock", async () => {
    const stateDir = await stateDirectory();
    await writeRoutes(stateDir, [route]);
    let waiting = false;
    const { abort, running } = startSupervisor(stateDir, {
      createController: () => ({
        async restartIfStopped() {
          waiting = true;
          if (!abort.signal.aborted) {
            await new Promise<void>((resolve) => abort.signal.addEventListener("abort", () => resolve(), { once: true }));
          }
          return { outcome: "cancelled" };
        },
        async whileRoutingLocked<T>(action: () => Promise<T>) { return await action(); },
      }),
      backoffBaseMs: 5, heartbeatMs: 20,
    });
    await waitFor(async () => waiting);
    const heartbeat = (await readSupervisorRecord(stateDir))?.heartbeatAt;
    await waitFor(async () => (await readSupervisorRecord(stateDir))?.heartbeatAt !== heartbeat);
    expect(await readSupervisorRecord(stateDir)).toMatchObject({ state: "restarting" });
    abort.abort();
    await running;
  });

  it("records only the executable name in the launcher command", async () => {
    const original = process.argv;
    process.argv = ["node", "/path/devfn.js", "up", "--token", "hunter2", "--password=abc", "-psecret", "positional"];
    const wrapper = ["node", "/path/wrapper.js", "hunter2"];
    try {
      const launcher = await describeSupervisorLauncher(0);
      expect(launcher.command).toBe("node");
      process.argv = ["node", "test-secret.js", "up"];
      expect((await describeSupervisorLauncher(0)).command).toBe("node");
      process.argv = wrapper;
      expect((await describeSupervisorLauncher(0)).command).toBe("node");
    } finally { process.argv = original; }
  });

  it("reports a vanished supervisor even when a recorded timestamp is malformed", async () => {
    const stateDir = await stateDirectory();
    const child = spawnFixture();
    const birthSignature = await processBirthSignature(child.pid!);
    const startedAt = new Date().toISOString();
    await writeFile(path.join(stateDir, "proxy-supervisor.json"), JSON.stringify({ pid: child.pid, birthSignature, startedAt, state: "watching", updatedAt: {}, heartbeatAt: 5, events: [] }));
    await stopChild(child);
    expect((await proxySupervisionStatus(stateDir)).reason).toMatch(/last seen unknown/);
  });

  it.each([
    ["before", signalReason],
    ["after", "Every route belongs to a service that has exited; the next devroll up starts Caddy again."],
  ])("keeps the first stop cause when a signal arrives %s the no-routes decision", async (timing, reason) => {
    const stateDir = await stateDirectory();
    await writeRoutes(stateDir, [route]);
    const { abort, running } = startSupervisor(stateDir, {
      createController: () => ({
        async restartIfStopped(options) {
          if (timing === "before") abort.abort();
          await options?.onNoRoutes?.();
          if (timing === "after") abort.abort();
          return { outcome: "no-routes" };
        },
        async whileRoutingLocked<T>(action: () => Promise<T>) { return await action(); },
      }),
      pollMs: 20, backoffBaseMs: 5, abortReason: () => signalReason,
    });
    await running;
    expect(await readSupervisorRecord(stateDir)).toMatchObject({ state: "stopped", reason });
  });
});
