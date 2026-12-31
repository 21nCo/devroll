import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { allocateEphemeralPort, FilePortRegistry, caddyRootCertificatePath, probeForward, withRoutingLock } from "../../src/ports/index.js";
import { processBirthSignature, processExists } from "../../src/processes/index.js";
import { stopChild } from "../../test-support/child-processes.mjs";
import { CaddyProxyController, trustedProxyRoot, type ProxyRoute } from "../../src/proxy/index.js";
import { attach, AttachError, listAttachedNames, reclaimDeadAttaches, validateAttachName, validateAttachTarget, type Forward443Check } from "../../src/proxy/attach.js";
import { cleanups, createProxyFixture, generateSelfSignedCert, requestThroughProxy, spawnSleeper, startUpstreamServer, tempDir } from "./attach-fixture.js";

describe("@devroll/dev/proxy/attach", () => {
  it("routes https://demo.localhost:<httpsPort> through the fixture proxy to the upstream and cleans up on release()", async () => {
    const fixture = await createProxyFixture("demo.localhost");
    const upstream = await startUpstreamServer("hello-attach");

    const handle = await attach({ name: "demo", port: upstream.port, stateDir: fixture.stateDir });
    cleanups.push(() => handle.release());

    expect(handle.name).toBe("demo");
    expect(handle.hostname).toBe("demo.localhost");
    expect(handle.url).toBe(`https://demo.localhost:${fixture.ports.httpsPort}`);
    expect(handle.urls).toEqual([`https://demo.localhost:${fixture.ports.httpsPort}`]);
    expect(handle.forward443).toEqual({ installed: false, active: false, problems: [] });

    const response = await requestThroughProxy({ port: fixture.ports.httpsPort, host: "demo.localhost", path: "/ping", tls: true, ca: fixture.cert });
    expect(response).toEqual({ status: 200, body: "hello-attach:/ping" });

    const listed = await listAttachedNames(fixture.stateDir);
    expect(listed).toMatchObject([{ name: "demo", hostname: "demo.localhost", pid: process.pid, targetPort: upstream.port, tls: "internal" }]);

    // Idempotent release removes both the route and the claim.
    await handle.release();
    await handle.release();

    const afterRelease = await requestThroughProxy({ port: fixture.ports.httpsPort, host: "demo.localhost", tls: true, ca: fixture.cert });
    expect(afterRelease.status).toBe(404);
    expect(JSON.parse(await readFile(path.join(fixture.stateDir, "local-names.json"), "utf8"))).toEqual({ version: 1, claims: [] });
    expect(await new CaddyProxyController(fixture.stateDir).routes()).toEqual([]);
  });

  it("supports tls: 'none' on plain HTTP and reports port-less URL only when forward-443 is installed and check passes", async () => {
    const fixture = await createProxyFixture("demo.localhost");
    const upstream = await startUpstreamServer("plain-http");

    const httpHandle = await attach({ name: "demo", port: upstream.port, tls: "none", stateDir: fixture.stateDir });
    cleanups.push(() => httpHandle.release());
    expect(httpHandle.url).toBe(`http://demo.localhost:${fixture.ports.httpPort}`);
    const plainRes = await requestThroughProxy({ port: fixture.ports.httpPort, host: "demo.localhost", path: "/ok", tls: false });
    expect(plainRes).toEqual({ status: 200, body: "plain-http:/ok" });
    await httpHandle.release();

    // Fake anchor file installed (no sudo, no system changes).
    const anchorFile = path.join(fixture.root, "pf.anchor");
    await writeFile(anchorFile, "rdr on lo0 inet proto tcp from any to 127.0.0.1 port 443 -> 127.0.0.1 port 8445\n");
    const envWithAnchor = { ...process.env, DEVFN_FORWARD_ANCHOR_FILE: anchorFile };

    const passing = await attach({
      name: "demo",
      port: upstream.port,
      stateDir: fixture.stateDir,
      env: envWithAnchor,
      checkForward443: async () => ({ ok: true, problems: [] }),
    });
    cleanups.push(() => passing.release());
    expect(passing.url).toBe("https://demo.localhost");
    expect(passing.urls).toEqual(["https://demo.localhost", `https://demo.localhost:${fixture.ports.httpsPort}`]);
    expect(passing.forward443).toEqual({ installed: true, active: true, problems: [] });

    // After forward-443 undo removes the anchor file, listAttachedNames immediately advertises the direct HTTPS port.
    await rm(anchorFile, { force: true });
    const listedAfterUndo = await listAttachedNames(fixture.stateDir, { reclaim: false, env: envWithAnchor });
    expect(listedAfterUndo).toMatchObject([{
      name: "demo",
      url: `https://demo.localhost:${fixture.ports.httpsPort}`,
      urls: [`https://demo.localhost:${fixture.ports.httpsPort}`],
    }]);
    await passing.release();

    await writeFile(anchorFile, "rdr on lo0 inet proto tcp from any to 127.0.0.1 port 443 -> 127.0.0.1 port 8445\n");
    const failing = await attach({
      name: "demo",
      port: upstream.port,
      stateDir: fixture.stateDir,
      env: envWithAnchor,
      checkForward443: async () => ({ ok: false, problems: ["pf anchor is not loaded"] }),
    });
    cleanups.push(() => failing.release());
    expect(failing.url).toBe(`https://demo.localhost:${fixture.ports.httpsPort}`);
    expect(failing.urls).toEqual([`https://demo.localhost:${fixture.ports.httpsPort}`]);
    expect(failing.forward443).toEqual({ installed: true, active: false, problems: ["pf anchor is not loaded"] });
    await failing.release();

    // An inactive legacy forward pointing at the main HTTPS port falls back to probing the direct HTTPS listener.
    await writeFile(anchorFile, `rdr on lo0 inet proto tcp from any to 127.0.0.1 port 443 -> 127.0.0.1 port ${fixture.ports.httpsPort}\n`);
    const legacyFallback = await attach({
      name: "demo",
      port: upstream.port,
      stateDir: fixture.stateDir,
      env: envWithAnchor,
      checkForward443: async () => ({ ok: false, problems: ["pf is inactive"] }),
    });
    cleanups.push(() => legacyFallback.release());
    expect(legacyFallback.url).toBe(`https://demo.localhost:${fixture.ports.httpsPort}`);
    await legacyFallback.release();

    // An active legacy forward targeting the main HTTPS port advertises only port 443 (direct connections hang on macOS).
    const legacyActive = await attach({
      name: "demo",
      port: upstream.port,
      stateDir: fixture.stateDir,
      env: envWithAnchor,
      checkForward443: async () => ({ ok: true, problems: [] }),
    });
    cleanups.push(() => legacyActive.release());
    expect(legacyActive.url).toBe("https://demo.localhost");
    expect(legacyActive.urls).toEqual(["https://demo.localhost"]);
    expect(await listAttachedNames(fixture.stateDir, { reclaim: false, env: envWithAnchor })).toMatchObject([{
      name: "demo",
      url: "https://demo.localhost",
      urls: ["https://demo.localhost"],
    }]);
    await rm(anchorFile, { force: true });
    expect(await listAttachedNames(fixture.stateDir, { reclaim: false, env: envWithAnchor })).toMatchObject([{
      name: "demo",
      url: `https://demo.localhost:${fixture.ports.httpsPort}`,
      urls: [`https://demo.localhost:${fixture.ports.httpsPort}`],
    }]);
    await legacyActive.release();
  }, 30_000);

  it("refuses a second attach and concurrent attaches for the same name with DEVFN_LOCAL_NAME_HELD, then allows reuse after release", async () => {
    const fixture = await createProxyFixture("demo.localhost");
    const upstream = await startUpstreamServer();

    const first = await attach({ name: "demo", port: upstream.port, stateDir: fixture.stateDir });
    cleanups.push(() => first.release());

    await expect(attach({ name: "demo", port: upstream.port, stateDir: fixture.stateDir })).rejects.toMatchObject({
      code: "DEVFN_LOCAL_NAME_HELD",
      message: expect.stringContaining(`pid ${process.pid}`),
      details: expect.objectContaining({ hostname: "demo.localhost", holderPid: process.pid }),
    });

    await first.release();

    // Concurrent invocations competing under the proxy lock: exactly one wins, the other fails with DEVFN_LOCAL_NAME_HELD.
    const results = await Promise.allSettled([
      attach({ name: "demo", port: upstream.port, stateDir: fixture.stateDir }),
      attach({ name: "demo", port: upstream.port, stateDir: fixture.stateDir }),
    ]);
    const won = results.filter((item): item is PromiseFulfilledResult<Awaited<ReturnType<typeof attach>>> => item.status === "fulfilled");
    const lost = results.filter((item): item is PromiseRejectedResult => item.status === "rejected");
    for (const item of won) cleanups.push(() => item.value.release());
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(lost[0]!.reason).toMatchObject({ code: "DEVFN_LOCAL_NAME_HELD" });
  });

  it("reclaims a holder killed with SIGKILL, a crash between claim and route writes, and a reused PID with a different start identity", async () => {
    const fixture = await createProxyFixture("demo.localhost");
    const upstream = await startUpstreamServer();

    // 1. Live child holds the name -> SIGKILL -> next attach reclaims it.
    const killedHolder = spawnSleeper();
    await once(killedHolder, "spawn");
    const killedSig = (await processBirthSignature(killedHolder.pid!))!;
    const held = await attach({
      name: "demo",
      port: upstream.port,
      stateDir: fixture.stateDir,
      holder: { pid: killedHolder.pid!, birthSignature: killedSig },
      registerExitHandlers: false,
    });
    await expect(attach({ name: "demo", port: upstream.port, stateDir: fixture.stateDir })).rejects.toMatchObject({
      code: "DEVFN_LOCAL_NAME_HELD",
      details: expect.objectContaining({ holderPid: killedHolder.pid }),
    });

    await stopChild(killedHolder);
    expect(processExists(killedHolder.pid!)).toBe(false);

    const reclaimed = await attach({ name: "demo", port: upstream.port, stateDir: fixture.stateDir });
    cleanups.push(() => reclaimed.release());
    expect(reclaimed.hostname).toBe("demo.localhost");
    expect(reclaimed.instanceId).not.toBe(held.instanceId);
    await reclaimed.release();

    // 2. Holder crashes between writing the claim and activating the route.
    const midCrashHolder = spawnSleeper();
    await once(midCrashHolder, "spawn");
    const midCrashSig = (await processBirthSignature(midCrashHolder.pid!))!;
    // Write claim and kill child before route activation (simulated crash without rollback).
    await writeFile(path.join(fixture.stateDir, "local-names.json"), JSON.stringify({
      version: 1,
      claims: [{
        hostname: "demo.localhost",
        instanceId: `attach-demo-pid-${midCrashHolder.pid}-midcrash`,
        invocationId: "midcrash-inv",
        holder: `attach (pid ${midCrashHolder.pid})`,
        kind: "attach",
        pid: midCrashHolder.pid,
        birthSignature: midCrashSig,
        recordedAt: new Date().toISOString(),
        targetHost: "127.0.0.1",
        targetPort: upstream.port,
        tls: "internal",
      }],
    }));
    // While alive, the claim without route still blocks another attach.
    await expect(attach({ name: "demo", port: upstream.port, stateDir: fixture.stateDir })).rejects.toMatchObject({ code: "DEVFN_LOCAL_NAME_HELD" });
    await stopChild(midCrashHolder);
    const swept = await reclaimDeadAttaches(fixture.stateDir);
    expect(swept).toMatchObject([{ hostname: "demo.localhost", pid: midCrashHolder.pid }]);

    // 3. PID reuse: a live process runs at the recorded PID, but its birth signature differs.
    const oldProcess = spawnSleeper();
    await once(oldProcess, "spawn");
    const oldSignature = (await processBirthSignature(oldProcess.pid!))!;
    await stopChild(oldProcess);

    // Wait briefly so a newly spawned process gets a distinct start identity (macOS lstart has 1s granularity).
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    const liveReuser = spawnSleeper();
    await once(liveReuser, "spawn");
    const liveReuserSig = (await processBirthSignature(liveReuser.pid!))!;
    expect(liveReuserSig).not.toBe(oldSignature);

    await writeFile(path.join(fixture.stateDir, "local-names.json"), JSON.stringify({
      version: 1,
      claims: [{
        hostname: "demo.localhost",
        instanceId: `attach-demo-pid-${liveReuser.pid}-reused`,
        invocationId: "reused-inv",
        holder: `attach (pid ${liveReuser.pid})`,
        kind: "attach",
        pid: liveReuser.pid,
        birthSignature: oldSignature,
        recordedAt: new Date().toISOString(),
        targetHost: "127.0.0.1",
        targetPort: upstream.port,
        tls: "internal",
      }],
    }));
    expect(processExists(liveReuser.pid!)).toBe(true);
    const afterReuse = await attach({ name: "demo", port: upstream.port, stateDir: fixture.stateDir });
    cleanups.push(() => afterReuse.release());
    expect(afterReuse.hostname).toBe("demo.localhost");
    expect(afterReuse.pid).toBe(process.pid);
    await afterReuse.release();
  }, 30_000);

  it.each([
    ["dots in label", "api.demo"],
    ["dots before .localhost", "api.demo.localhost"],
    ["uppercase name", "Demo"],
    ["uppercase suffix", "demo.LOCALHOST"],
    ["over 63 chars", "a".repeat(64)],
    ["non-.localhost domain", "demo.example.com"],
    ["non-.localhost .local", "demo.local"],
    ["bare localhost", "localhost"],
    ["double localhost", "localhost.localhost"],
    ["leading hyphen", "-demo"],
    ["trailing hyphen", "demo-"],
    ["underscore", "demo_1"],
    ["empty string", ""],
  ])("refuses invalid name (%s: %j) before any state is written", async (_label, badName) => {
    const emptyState = tempDir("devfn-attach-invalid-name-");
    expect(() => validateAttachName(badName)).toThrow(AttachError);
    await expect(attach({ name: badName, port: 4100, stateDir: emptyState })).rejects.toMatchObject({ code: "DEVFN_ATTACH_INVALID" });
    expect(await readdir(emptyState)).toEqual([]);
  });

  it.each([
    ["wildcard IPv4", "0.0.0.0", 4100],
    ["wildcard IPv6", "::", 4100],
    ["LAN IPv4", "192.168.1.10", 4100],
    ["non-127.0.0.1 loopback", "127.0.0.2", 4100],
    ["hostname instead of IP", "localhost", 4100],
    ["external domain", "example.com", 4100],
    ["port zero", "127.0.0.1", 0],
    ["port above 65535", "127.0.0.1", 70000],
    ["fractional port", "127.0.0.1", 3000.5],
  ])("refuses non-loopback or invalid target (%s) before any state is written", async (_label, host, port) => {
    const emptyState = tempDir("devfn-attach-invalid-target-");
    expect(() => validateAttachTarget(host, port)).toThrow(AttachError);
    await expect(attach({ name: "demo", host, port, stateDir: emptyState })).rejects.toMatchObject({ code: "DEVFN_ATTACH_INVALID" });
    expect(await readdir(emptyState)).toEqual([]);
  });

  it("rolls back claim and route when health check fails", async () => {
    const fixture = await createProxyFixture("demo.localhost");
    // Allocate a closed port so the proxy receives ECONNREFUSED -> 502.
    const closedPort = await allocateEphemeralPort();

    await expect(attach({
      name: "demo",
      port: closedPort,
      stateDir: fixture.stateDir,
      healthTimeoutMs: 300,
      healthIntervalMs: 50,
    })).rejects.toMatchObject({ code: "DEVFN_ROUTE_UNHEALTHY" });

    expect(JSON.parse(await readFile(path.join(fixture.stateDir, "local-names.json"), "utf8"))).toEqual({ version: 1, claims: [] });
    expect(await new CaddyProxyController(fixture.stateDir).routes()).toEqual([]);
  });

  it("keeps release retryable after a transient proxy removal failure or unreadable claims file", async () => {
    const fixture = await createProxyFixture("demo.localhost");
    const upstream = await startUpstreamServer();
    const proxy = new CaddyProxyController(fixture.stateDir);
    const originalRemove = proxy.removeInstance.bind(proxy);
    let failOnce = true;
    proxy.removeInstance = async (instanceId) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("transient caddy reload failure");
      }
      return await originalRemove(instanceId);
    };

    const handle = await attach({ name: "demo", port: upstream.port, tls: "none", stateDir: fixture.stateDir, proxy, registerExitHandlers: false });
    await expect(handle.release()).rejects.toThrow("transient caddy reload failure");
    expect((JSON.parse(await readFile(path.join(fixture.stateDir, "local-names.json"), "utf8")) as { claims: unknown[] }).claims).toHaveLength(1);

    // Corrupting local-names.json temporarily must also fail release() instead of dropping the claim silently.
    const claimsPath = path.join(fixture.stateDir, "local-names.json");
    const savedClaims = await readFile(claimsPath, "utf8");
    await writeFile(claimsPath, "{not-json");
    await expect(handle.release()).rejects.toMatchObject({ code: "DEVFN_ATTACH_STATE_INVALID" });
    await writeFile(claimsPath, savedClaims);
    await handle.release();
    expect(JSON.parse(await readFile(claimsPath, "utf8"))).toEqual({ version: 1, claims: [] });
    expect(await new CaddyProxyController(fixture.stateDir).routes()).toEqual([]);
  });

  it("refuses ports actively leased by a running DevFn lifecycle and recovers cleanupPending claims after failed rollback", async () => {
    const fixture = await createProxyFixture("demo.localhost");
    const registry = new FilePortRegistry(path.join(fixture.stateDir, "registry.json"));
    const liveSig = (await processBirthSignature(process.pid))!;
    // The registry leases only a free port; the lease is refused before any health probe, so nothing listens on it.
    const upstream = { port: await allocateEphemeralPort() };

    // 1. Active lifecycle TCP lease on upstream.port blocks attach().
    await registry.reserve({
      projectId: "demo-project",
      instanceId: "lifecycle-web",
      invocationId: "lifecycle-inv",
      profile: "default",
      requests: [{ name: "web", spec: { preferred: upstream.port, exact: true } }],
    });
    await registry.recordOwners("lifecycle-inv", "web", [{ process: { pid: process.pid, birthSignature: liveSig, recordedAt: new Date().toISOString() } }]);
    await registry.markActive("lifecycle-inv");
    await expect(attach({ name: "demo", port: upstream.port, tls: "none", stateDir: fixture.stateDir })).rejects.toMatchObject({
      code: "DEVFN_ATTACH_INVALID",
      details: expect.objectContaining({ targetPort: upstream.port, holderInstanceId: "lifecycle-web" }),
    });
    await registry.release({ invocationId: "lifecycle-inv" });

    // 2. Health check + rollback removeInstance both fail -> claim marked cleanupPending -> next reclaim cleans it even while holder PID is alive.
    const closedPort = await allocateEphemeralPort();

    const flakyProxy = new CaddyProxyController(fixture.stateDir);
    const realRemove = flakyProxy.removeInstance.bind(flakyProxy);
    let failRollback = true;
    flakyProxy.removeInstance = async (instanceId) => {
      if (failRollback) { failRollback = false; throw new Error("caddy busy during rollback"); }
      return await realRemove(instanceId);
    };
    await expect(attach({
      name: "demo",
      port: closedPort,
      tls: "none",
      stateDir: fixture.stateDir,
      proxy: flakyProxy,
      healthTimeoutMs: 150,
      healthIntervalMs: 30,
      registerExitHandlers: false,
    })).rejects.toMatchObject({
      code: "DEVFN_ROUTE_UNHEALTHY",
      details: expect.objectContaining({ cleanupPending: true, rollbackError: "caddy busy during rollback" }),
    });
    expect(await listAttachedNames(fixture.stateDir, { reclaim: false })).toEqual([]);
    const recovered = await reclaimDeadAttaches(fixture.stateDir, { proxy: flakyProxy });
    expect(recovered).toMatchObject([{ name: "demo", hostname: "demo.localhost", pid: process.pid }]);
    // Second reclaim does not report the already-failed/stopped invocation again.
    expect(await reclaimDeadAttaches(fixture.stateDir, { proxy: flakyProxy })).toEqual([]);
  });

  it("refuses a port a starting DevFn lifecycle has planned but not yet activated", async () => {
    const fixture = await createProxyFixture("demo.localhost");
    const registry = new FilePortRegistry(path.join(fixture.stateDir, "registry.json"));
    const liveSig = (await processBirthSignature(process.pid))!;
    const upstream = { port: await allocateEphemeralPort() };
    await registry.reserve({
      projectId: "demo-project",
      instanceId: "lifecycle-starting",
      invocationId: "lifecycle-starting-inv",
      profile: "default",
      requests: [{ name: "web", spec: { preferred: upstream.port, exact: true } }],
    });
    await registry.recordOwners("lifecycle-starting-inv", "web", [{ process: { pid: process.pid, birthSignature: liveSig, recordedAt: new Date().toISOString() } }]);
    await expect(attach({ name: "demo", port: upstream.port, tls: "none", stateDir: fixture.stateDir, registerExitHandlers: false })).rejects.toMatchObject({
      code: "DEVFN_ATTACH_INVALID",
      details: expect.objectContaining({ targetPort: upstream.port, holderInstanceId: "lifecycle-starting" }),
    });
    expect(await listAttachedNames(fixture.stateDir, { reclaim: false })).toEqual([]);
    await registry.release({ invocationId: "lifecycle-starting-inv" });
  });

  it("reclaims a dead attach registry invocation left before claim or route writes", async () => {
    const fixture = await createProxyFixture("demo.localhost");
    const dead = spawnSleeper();
    await once(dead, "spawn");
    const deadSig = (await processBirthSignature(dead.pid!))!;
    const registry = new FilePortRegistry(path.join(fixture.stateDir, "registry.json"));
    const deadInstanceId = `attach-orphan-pid-${dead.pid}-12345678`;
    await registry.reserve({
      projectId: "attach",
      instanceId: deadInstanceId,
      invocationId: "orphan-inv",
      profile: "attach",
      requests: [],
      proxyListenerPorts: [fixture.ports.httpPort],
      owners: [{ node: "attach", process: { pid: dead.pid!, birthSignature: deadSig, recordedAt: new Date().toISOString() } }],
      initialState: "ready",
    });
    await stopChild(dead);

    const swept = await reclaimDeadAttaches(fixture.stateDir);
    expect(swept).toMatchObject([{ name: "orphan", hostname: "orphan.localhost", instanceId: deadInstanceId }]);
    expect(await reclaimDeadAttaches(fixture.stateDir)).toEqual([]);
    const after = await registry.read();
    expect(after.invocations.find((inv) => inv.id === "orphan-inv")?.state).toBe("stopped");
  });

  it.skipIf(process.platform === "win32")("releases all attached handles on SIGTERM and preserves host process.once signal listeners", async () => {
    const fixture = await createProxyFixture("web.localhost");
    const upstream = await startUpstreamServer();
    const attachSourceUrl = new URL("../../src/proxy/attach.ts", import.meta.url).href;

    // 1. Multiple handles in one process without host listeners: both released before re-raising SIGTERM.
    const holderScript = path.join(fixture.root, "multi-attach.mjs");
    await writeFile(holderScript, `
      import { attach } from ${JSON.stringify(attachSourceUrl)};
      await attach({ name: "web", port: ${upstream.port}, tls: "none", stateDir: ${JSON.stringify(fixture.stateDir)} });
      await attach({ name: "api", port: ${upstream.port}, tls: "none", stateDir: ${JSON.stringify(fixture.stateDir)} });
      process.stdout.write("READY\\n");
      setInterval(() => {}, 1000);
    `);
    const child = spawn(process.execPath, ["--import", "tsx", holderScript], { env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    cleanups.push(() => stopChild(child));
    await new Promise<void>((resolve, reject) => {
      let out = "";
      let err = "";
      child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString(); if (out.includes("READY")) resolve(); });
      child.stderr.on("data", (chunk: Buffer) => { err += chunk.toString(); });
      child.once("exit", (code, signal) => reject(new Error(`holder exited early (${code}/${signal}): ${err}`)));
    });
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    await exited;
    expect(JSON.parse(await readFile(path.join(fixture.stateDir, "local-names.json"), "utf8"))).toEqual({ version: 1, claims: [] });
    expect(await new CaddyProxyController(fixture.stateDir).routes()).toEqual([]);

    // 2. Host registered process.once("SIGTERM"): attach cleans up without re-raising SIGTERM while host shuts down.
    const hostScript = path.join(fixture.root, "host-once.mjs");
    await writeFile(hostScript, `
      import { attach } from ${JSON.stringify(attachSourceUrl)};
      process.once("SIGTERM", () => {
        setTimeout(() => { process.stdout.write("HOST_DONE\\n"); process.exit(0); }, 250);
      });
      await attach({ name: "hostapp", port: ${upstream.port}, tls: "none", stateDir: ${JSON.stringify(fixture.stateDir)} });
      process.stdout.write("READY\\n");
      setInterval(() => {}, 1000);
    `);
    const hostChild = spawn(process.execPath, ["--import", "tsx", hostScript], { env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    cleanups.push(() => stopChild(hostChild));
    let hostOut = "";
    await new Promise<void>((resolve, reject) => {
      let err = "";
      hostChild.stdout.on("data", (chunk: Buffer) => { hostOut += chunk.toString(); if (hostOut.includes("READY")) resolve(); });
      hostChild.stderr.on("data", (chunk: Buffer) => { err += chunk.toString(); });
      hostChild.once("exit", (code, signal) => reject(new Error(`host exited early (${code}/${signal}): ${err}`)));
    });
    const hostExited = once(hostChild, "exit");
    hostChild.kill("SIGTERM");
    const [hostCode, hostSignal] = await hostExited;
    expect(hostCode).toBe(0);
    expect(hostSignal).toBeNull();
    expect(hostOut).toContain("HOST_DONE");
    expect(JSON.parse(await readFile(path.join(fixture.stateDir, "local-names.json"), "utf8"))).toEqual({ version: 1, claims: [] });
  }, 30_000);

  it("checks the port 443 forward by handshake alone, before anything listens upstream, and stops on abort", async () => {
    const fixture = await createProxyFixture();
    const upstream = net.createServer(); // Accepts and never answers, like a dial the proxy is still retrying.
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const sockets: net.Socket[] = [];
    upstream.on("connection", (socket) => sockets.push(socket));
    cleanups.push(async () => { for (const socket of sockets) socket.destroy(); await new Promise<void>((resolve) => upstream.close(() => resolve())); });
    const handle = await attach({ name: "demo", port: (upstream.address() as net.AddressInfo).port, stateDir: fixture.stateDir, waitForHealth: false });
    cleanups.push(() => handle.release());

    const port = fixture.ports.httpsPort;
    expect(await probeForward("127.0.0.1", "demo.localhost", { port, handshakeOnly: true })).toMatchObject({ ok: true });
    expect(await probeForward("127.0.0.1", "demo.localhost", { port, signal: AbortSignal.timeout(200) })).toMatchObject({ ok: false, error: "cancelled" });
  });

  it("proves an answer by the certificate of the connection that gave it", async () => {
    const [own, foreign] = await Promise.all(["own", "foreign"].map(async (name) => await generateSelfSignedCert("demo.localhost", tempDir(`devfn-attach-${name}-`), true)));
    const listen = async (server: net.Server): Promise<number> => {
      const sockets = new Set<net.Socket>();
      server.on("connection", (socket) => { sockets.add(socket); socket.on("error", () => undefined); });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      cleanups.push(async () => { for (const socket of sockets) socket.destroy(); await new Promise<void>((resolve) => server.close(() => resolve())); });
      return (server.address() as net.AddressInfo).port;
    };
    const serve = async (material: { cert: string; key: string }) => await listen(https.createServer(material, (_request, response) => { response.setHeader("connection", "close"); response.end(); }));
    const [port, foreignPort] = [await serve(own), await serve(foreign)];
    const probe = async (host: string, options: { port: number; root?: string; handshakeOnly?: boolean }) => (await probeForward("127.0.0.1", host, options)).proven;
    for (const handshakeOnly of [false, true]) {
      expect(await probe("demo.localhost", { port, root: own.cert, handshakeOnly })).toBe(true);
      expect(await probe("demo.localhost", { port, root: foreign.cert, handshakeOnly })).toBe(false);
      expect(await probe("other.localhost", { port, root: own.cert, handshakeOnly })).toBe(false);
      expect(await probe("demo.localhost", { port, handshakeOnly })).toBeUndefined();
      // Whichever connection such a program passes on to the proxy, the one with its own answer proves nothing.
      for (const passedOn of [0, 1]) {
        let connections = 0;
        const mixed = await listen(net.createServer((client) => {
          const upstream = net.connect(connections++ % 2 === passedOn ? port : foreignPort, "127.0.0.1");
          client.pipe(upstream).pipe(client);
          client.on("error", () => upstream.destroy());
          upstream.on("error", () => client.destroy());
        }));
        const result = await probeForward("127.0.0.1", "demo.localhost", { port: mixed, root: own.cert, handshakeOnly });
        expect(result).toMatchObject({ ok: true, proven: (handshakeOnly ? 0 : 1) === passedOn });
      }
    }
  });

  it.skipIf(process.platform === "win32")("takes the proxy's root certificate from this user's files while the proxy has an admin port", async () => {
    const data = tempDir("devfn-attach-root-");
    const env = { XDG_DATA_HOME: data };
    const file = caddyRootCertificatePath(env);
    expect(file).toBe(path.join(data, "caddy", "pki", "authorities", "local", "root.crt"));
    const admin = http.createServer((_request, response) => { response.end(JSON.stringify({ root_certificate: "-----BEGIN CERTIFICATE-----\nfrom the port\n" })); });
    await new Promise<void>((resolve) => admin.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => { admin.closeAllConnections(); await new Promise<void>((resolve) => admin.close(() => resolve())); });
    const endpoint = { adminPort: (admin.address() as net.AddressInfo).port };
    expect(await trustedProxyRoot(endpoint, env)).toBeUndefined();
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file, "from the file");
    expect(await trustedProxyRoot(endpoint, env)).toBeUndefined();
    const keys = ["root.key", "intermediate.key"].map((name) => path.join(path.dirname(file), name));
    for (const key of keys) await writeFile(key, "", { mode: 0o600 });
    expect(await trustedProxyRoot(endpoint, env)).toBe("from the file");
    for (const [name, wide, before] of [[keys[0], 0o640, 0o600], [keys[1], 0o604, 0o600], [file, 0o666, 0o600], [path.dirname(file), 0o777, 0o700], [data, 0o777, 0o700]] as const) {
      await chmod(name, wide);
      expect(await trustedProxyRoot(endpoint, env), name).toBeUndefined();
      await chmod(name, before);
    }
    expect(await trustedProxyRoot(endpoint, env)).toBe("from the file");
  });

  it.skipIf(process.platform === "win32")("trusts the root certificate beside a socket file only while the file and its folder are the user's alone and the proxy names the same one", async () => {
    const root = tempDir("devfn-root-");
    const [own, foreign] = await Promise.all(["own", "foreign"].map(async (name) => (await generateSelfSignedCert("demo.localhost", tempDir(`devfn-root-${name}-`), true)).cert));
    const env = { XDG_DATA_HOME: path.join(root, "data") };
    const file = caddyRootCertificatePath(env);
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file, own);
    for (const name of ["root.key", "intermediate.key"]) await writeFile(path.join(path.dirname(file), name), "", { mode: 0o600 });
    const folder = path.join(root, "caddy");
    await mkdir(folder, { mode: 0o700 });
    const adminSocket = path.join(folder, "admin.sock");
    let named = own;
    const admin = http.createServer((_request, response) => { response.end(JSON.stringify({ root_certificate: named })); });
    await new Promise<void>((resolve) => admin.listen(adminSocket, resolve));
    cleanups.push(async () => { admin.closeAllConnections(); await new Promise<void>((resolve) => admin.close(() => resolve())); });
    await chmod(adminSocket, 0o600);
    const endpoint = { adminPort: 1, adminSocket };
    expect(await trustedProxyRoot(endpoint, env)).toBe(own);
    for (const [name, wide, before] of [[adminSocket, 0o666, 0o600], [folder, 0o755, 0o700], [root, 0o777, 0o700]] as const) {
      await chmod(name, wide);
      expect(await trustedProxyRoot(endpoint, env), name).toBeUndefined();
      await chmod(name, before);
    }
    named = foreign;
    expect(await trustedProxyRoot(endpoint, env)).toBeUndefined();
    named = own;
    expect(await trustedProxyRoot(endpoint, env)).toBe(own);
    // The keys of the names it signed count like its own, and so do the folders new ones are made in.
    const data = path.join(root, "data", "caddy");
    const name = path.join(data, "certificates", "local", "wildcard_.demo.localhost");
    await mkdir(name, { recursive: true, mode: 0o700 });
    const key = path.join(name, "wildcard_.demo.localhost.key");
    await writeFile(key, "", { mode: 0o600 });
    expect(await trustedProxyRoot(endpoint, env)).toBe(own);
    const secrets = [key, path.join(path.dirname(file), "root.key"), path.join(path.dirname(file), "intermediate.key")];
    const folders = [name, path.dirname(name), path.join(data, "certificates"), path.dirname(file), path.join(data, "pki"), data];
    for (const entry of [...secrets, ...folders]) {
      const before = secrets.includes(entry) ? 0o600 : 0o700;
      await chmod(entry, before | 0o040);
      expect(await trustedProxyRoot(endpoint, env), entry).toBeUndefined();
      await chmod(entry, before);
      if (process.platform !== "darwin") continue;
      execFileSync("/bin/chmod", ["+a", "everyone allow read", entry]);
      expect(await trustedProxyRoot(endpoint, env), entry).toBeUndefined();
      execFileSync("/bin/chmod", ["-N", entry]);
    }
    expect(await trustedProxyRoot(endpoint, env)).toBe(own);
  });

  it("gives the address without a port when a note is all the check has, and does not ask for the forward again when the name answers", async () => {
    const fixture = await createProxyFixture();
    const upstream = await startUpstreamServer();
    const anchorFile = path.join(fixture.root, "pf.anchor");
    await writeFile(anchorFile, "rdr on lo0 inet proto tcp from any to 127.0.0.1 port 443 -> 127.0.0.1 port 8445\n");
    const attached = async (check: Forward443Check) => {
      const handle = await attach({ name: "demo", port: upstream.port, stateDir: fixture.stateDir, env: { ...process.env, DEVFN_FORWARD_ANCHOR_FILE: anchorFile }, plainNames: { ready: true }, checkForward443: async () => check });
      cleanups.push(() => handle.release());
      await handle.release();
      return handle;
    };
    const noted = await attached({ ok: true, problems: [], notes: ["The list could not be read."] });
    expect(noted).toMatchObject({ url: "https://demo.localhost", forward443: { active: true, problems: [], notes: ["The list could not be read."] } });
    expect(noted.reason).toBeUndefined();
    const probes = [{ address: "127.0.0.1", ok: true }];
    expect((await attached({ ok: false, problems: ["Another program may answer there."], probes })).reason).toBe("The address keeps its port. Another program may answer there.");
    expect((await attached({ ok: false, problems: ["No answer."], probes: [{ address: "127.0.0.1", ok: false }] })).reason).toMatch(/^Port 443 does not reach DevFn's proxy: No answer\. To set the forward up again/);
  });

  it("refuses a malformed or exited holder", async () => {
    const fixture = await createProxyFixture();
    const birthSignature = (await processBirthSignature(process.pid))!;
    await expect(attach({ name: "demo", port: 7377, stateDir: fixture.stateDir, holder: { pid: process.pid, birthSignature, recordedAt: "" } })).rejects.toMatchObject({ code: "DEVFN_ATTACH_INVALID" });
    expect(await readdir(fixture.stateDir)).toEqual(["proxy-owner.json"]);

    const exited = spawnSleeper();
    await once(exited, "spawn");
    const holder = { pid: exited.pid!, birthSignature: (await processBirthSignature(exited.pid!))! };
    await stopChild(exited);
    await expect(attach({ name: "demo", port: 7377, stateDir: fixture.stateDir, holder })).rejects.toMatchObject({ code: "DEVFN_ATTACH_INVALID", message: expect.stringContaining("not running") });
  });

  it("lists only names whose route is active, whatever the proxy settings of this shell", async () => {
    const fixture = await createProxyFixture();
    const upstream = await startUpstreamServer();
    const env = { ...process.env, DEVFN_PROXY_HTTPS_PORT: "abc" };
    expect(await listAttachedNames(fixture.stateDir, { reclaim: false, env })).toEqual([]);
    let whileActivating: unknown;
    const proxy = new (class extends CaddyProxyController {
      override async upsert(...args: Parameters<CaddyProxyController["upsert"]>) {
        whileActivating = await listAttachedNames(fixture.stateDir, { reclaim: false });
        return await super.upsert(...args);
      }
    })(fixture.stateDir);
    const handle = await attach({ name: "demo", port: upstream.port, stateDir: fixture.stateDir, proxy });
    cleanups.push(() => handle.release());
    expect(whileActivating).toEqual([]);
    expect(await listAttachedNames(fixture.stateDir, { reclaim: false, env })).toMatchObject([{ name: "demo" }]);

    // An unreadable route file shows no active name, and fails only a caller that asks for strict state.
    const routesFile = path.join(fixture.stateDir, "proxy-routes.json");
    const routes = await readFile(routesFile, "utf8");
    await writeFile(routesFile, "{");
    expect(await listAttachedNames(fixture.stateDir, { reclaim: false, env, ignoreUnreadable: true })).toEqual([]);
    await expect(listAttachedNames(fixture.stateDir, { reclaim: false, env })).rejects.toThrow();
    await writeFile(routesFile, routes);
  });

  it("keeps a service's route whose instance only shares the attach prefix", async () => {
    const fixture = await createProxyFixture("service.localhost");
    const upstream = await startUpstreamServer();
    const controller = new CaddyProxyController(fixture.stateDir);
    const birthSignature = (await processBirthSignature(process.pid))!;
    const base = { instanceId: "attach-service", targetHost: "127.0.0.1" as const, targetPort: upstream.port, tls: "off" as const };
    await controller.upsert([{ ...base, id: "attach-service:web", hostname: "service.localhost", serviceProcess: { pid: process.pid, birthSignature } }], "attach-service");
    // Even with a finished reservation of its own in a project of the same name.
    const registry = new FilePortRegistry(path.join(fixture.stateDir, "registry.json"));
    await registry.reserve({ projectId: "attach", instanceId: "attach-service", invocationId: "service", profile: "default", requests: [] });
    await registry.release({ invocationId: "service" });
    const exited = spawnSleeper();
    await once(exited, "spawn");
    const holder = { pid: exited.pid!, birthSignature: (await processBirthSignature(exited.pid!))!, recordedAt: new Date().toISOString() };
    await stopChild(exited);
    await registry.reserve({ projectId: "attach", instanceId: "attach-service", invocationId: "unfinished", profile: "default", requests: [], initialState: "ready", owners: [{ node: "service", process: holder }] });
    await controller.upsert([{ ...base, instanceId: "attach-plain", id: "attach-plain:web", hostname: "plain.localhost" }], "attach-plain");
    expect(await reclaimDeadAttaches(fixture.stateDir)).toEqual([]);
    expect((await controller.routes()).map((item) => item.instanceId).sort()).toEqual(["attach-plain", "attach-service"]);
    // Nothing recorded the plain route's lifecycle, so its name counts as held.
    await expect(attach({ name: "plain", port: upstream.port, stateDir: fixture.stateDir })).rejects.toMatchObject({ code: "DEVFN_LOCAL_NAME_HELD", message: expect.stringContaining("devroll dev ports gc") });
    expect((await controller.routes()).map((item) => item.instanceId).sort()).toEqual(["attach-plain", "attach-service"]);
  });

  it("keeps its claim for recovery when a release cannot end its registry reservation", async () => {
    const fixture = await createProxyFixture();
    const upstream = await startUpstreamServer();
    const registryFile = path.join(fixture.stateDir, "registry.json");
    const claims = async () => JSON.parse(await readFile(path.join(fixture.stateDir, "local-names.json"), "utf8")).claims;
    let whileRemoving: unknown;
    const proxy = new (class extends CaddyProxyController {
      override async removeInstance(instanceId: string) { whileRemoving = await claims(); await super.removeInstance(instanceId); }
    })(fixture.stateDir);
    const handle = await attach({ name: "demo", port: upstream.port, stateDir: fixture.stateDir, proxy });
    const reserved = await readFile(registryFile, "utf8");
    await writeFile(registryFile, "{");
    await expect(handle.release()).rejects.toThrow();
    // Marked before anything ends, so a later failed write leaves it recoverable too.
    expect(whileRemoving).toMatchObject([{ cleanupPending: true }]);
    expect(await claims()).toMatchObject([{ cleanupPending: true }]);
    await writeFile(registryFile, reserved);
    expect(await reclaimDeadAttaches(fixture.stateDir)).toMatchObject([{ name: "demo" }]);
    await handle.release();
    expect(await claims()).toEqual([]);
  });

  it("keeps its claim for recovery when a failed attach cannot end its registry reservation", async () => {
    const fixture = await createProxyFixture();
    const registryFile = path.join(fixture.stateDir, "registry.json");
    let reserved = "";
    const proxy = new (class extends CaddyProxyController {
      override async upsert(): Promise<ProxyRoute[]> {
        reserved = await readFile(registryFile, "utf8");
        await writeFile(registryFile, "{");
        throw new Error("test activation failed");
      }
    })(fixture.stateDir);
    await expect(attach({ name: "demo", port: 7377, stateDir: fixture.stateDir, proxy })).rejects.toMatchObject({ message: expect.stringMatching(/test activation failed.*rollback failed/), details: { cleanupPending: true } });
    expect(JSON.parse(await readFile(path.join(fixture.stateDir, "local-names.json"), "utf8")).claims).toMatchObject([{ hostname: "demo.localhost", cleanupPending: true }]);
    await writeFile(registryFile, reserved);
    expect(await reclaimDeadAttaches(fixture.stateDir)).toMatchObject([{ name: "demo" }]);
    expect((await new FilePortRegistry(registryFile).read()).invocations).toMatchObject([{ state: "stopped" }]);
  });

  it("sweeps without waiting for a held routing lock when nothing is attached, and ends a needed wait on abort", async () => {
    const fixture = await createProxyFixture();
    const upstream = await startUpstreamServer();
    const whileLocked = async (action: () => Promise<void>) => {
      let release!: () => void;
      const released = new Promise<void>((resolve) => { release = resolve; });
      let holder!: Promise<void>;
      await new Promise<void>((locked) => { holder = withRoutingLock(fixture.stateDir, async () => { locked(); await released; }); });
      try { await action(); } finally { release(); await holder; }
    };

    // Released attaches leave only ended registry records, which need no sweep.
    const ended = await attach({ name: "demo", port: upstream.port, tls: "none", stateDir: fixture.stateDir, registerExitHandlers: false });
    await ended.release();
    await whileLocked(async () => { expect(await reclaimDeadAttaches(fixture.stateDir)).toEqual([]); });

    // A dead holder's claim needs the lock: the wait ends on abort, and the next sweep reclaims it.
    const child = spawnSleeper();
    await once(child, "spawn");
    const birthSignature = (await processBirthSignature(child.pid!))!;
    await attach({ name: "demo", port: upstream.port, tls: "none", stateDir: fixture.stateDir, holder: { pid: child.pid!, birthSignature }, registerExitHandlers: false });
    await stopChild(child);
    await whileLocked(async () => {
      await expect(reclaimDeadAttaches(fixture.stateDir, { signal: AbortSignal.timeout(200) })).rejects.toMatchObject({ name: "TimeoutError" });
    });
    expect(await reclaimDeadAttaches(fixture.stateDir)).toMatchObject([{ hostname: "demo.localhost", pid: child.pid }]);
  }, 20_000);
});
