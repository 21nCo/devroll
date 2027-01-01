import { signalFixtureProcess } from "../../test-support/child-processes.mjs";
import { execFileSync } from "node:child_process";
import dgram from "node:dgram";
import { access, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";

const scan = vi.hoisted(() => ({ unattributable: false }));
const faults = vi.hoisted(() => ({ ownerWrite: false, unlink: "" }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const writeFile: typeof actual.writeFile = async (file, ...rest) => {
    if (faults.ownerWrite && path.basename(String(file)).startsWith("proxy-owner.json")) throw Object.assign(new Error("EACCES: owner record"), { code: "EACCES" });
    return await actual.writeFile(file, ...rest);
  };
  const unlink: typeof actual.unlink = async (file) => {
    if (file === faults.unlink) throw Object.assign(new Error("EACCES: fixture file"), { code: "EACCES" });
    await actual.unlink(file);
  };
  return { ...actual, default: { ...actual, writeFile, unlink }, writeFile, unlink };
});
vi.mock("../../src/ports/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/ports/index.js")>();
  return {
    ...actual,
    // A non-dumpable owner (setcap Caddy on Linux) is invisible to same-user
    // socket inspection even though inspection itself succeeds.
    scanListenerState: async (includeDocker?: boolean) => scan.unattributable
      ? { listeners: [], inspection: { tcp: true, udp: true, docker: false } }
      : await actual.scanListenerState(includeDocker),
  };
});

import { isPortAvailable, proxyAdminAddress, proxyAdminSocket, requestedProxySettings, socketFileFree, withFileLock } from "../../src/ports/index.js";
import { processBirthSignature } from "../../src/processes/index.js";
import { CaddyProxyController, proxyListenerPorts, registerDomain, type ProxyRoute } from "../../src/proxy/index.js";
import { REMOTE_LEGACY_TARGET_PORT } from "../../src/ports/proxy-state.js";
import { caddyAdminLockPath } from "../../test-support/shared-locks.mjs";

// Stands in for `caddy run`: its admin endpoint, the one its configuration names, answers immediately, like
// Caddy's, and it confirms startup through --pingback only when told to.
// "pingback-open" echoes the nonce but keeps the connection open, as Caddy 2.10 does.
const fakeRun = `import { connect } from "node:net";
import dgram from "node:dgram";
import http from "node:http";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
const adminEndpoint = () => {
  const socket = /admin "unix\\/([^"]+)"/.exec(readFileSync(process.argv[process.argv.indexOf("--config") + 1], "utf8"))?.[1];
  if (!socket) return [Number(process.env.DEVFN_PROXY_ADMIN_PORT), "127.0.0.1"];
  rmSync(socket, { force: true });
  return [socket];
};
const pingback = process.argv[process.argv.indexOf("--pingback") + 1];
if (process.env.DEVFN_TEST_RUN_MODE === "slow-exit") {
  // Holds an HTTP/3-style UDP listener and takes a while to exit on SIGTERM.
  dgram.createSocket("udp4").bind(Number(process.env.DEVFN_TEST_UDP_PORT), "127.0.0.1", () => writeFileSync(process.env.DEVFN_TEST_PID_FILE, String(process.pid)));
  process.on("SIGTERM", () => setTimeout(() => process.exit(0), 800));
}
http.createServer((_request, response) => response.end(readFileSync(process.env.DEVFN_TEST_ADMIN_CONFIG, "utf8"))).listen(...adminEndpoint());
if (process.env.DEVFN_TEST_RUN_MODE === "exit-before-pingback") setTimeout(() => process.exit(1), 600);
else {
  const chunks = [];
  if (process.env.DEVFN_TEST_RUN_MODE === "unconfirmed") {
    console.log('{"level":"error","msg":"made-up earlier error"}');
    process.on("SIGTERM", () => { console.log('{"level":"info","msg":"shutting down","signal":"SIGTERM"}'); process.exit(0); });
  }
  process.stdin.on("data", (chunk) => chunks.push(chunk));
  process.stdin.on("end", () => { const socket = connect(Number(pingback.split(":").pop()), "127.0.0.1", () => process.env.DEVFN_TEST_RUN_MODE === "pingback-open" ? socket.write(Buffer.concat(chunks)) : socket.end(Buffer.concat(chunks))); });
  setInterval(() => undefined, 1000);
}
`;

let stateDir: string;
let toolsDir: string;
const { adminPort } = requestedProxySettings();
const originalEnv = { ...process.env };
const route = (instanceId: string, id = `${instanceId}-app`): Omit<ProxyRoute, "updatedAt"> =>
  ({ id, instanceId, hostname: `${id}.localhost`, targetHost: "127.0.0.1", targetPort: 4100, tls: "off" });

const adminListen = (): string => proxyAdminAddress({ adminPort, adminSocket: proxyAdminSocket(stateDir) });
const adminFree = async (): Promise<boolean> => {
  const socket = proxyAdminSocket(stateDir);
  return socket === undefined ? await isPortAvailable(adminPort) : await socketFileFree(socket);
};

/** Whether Caddy's admin endpoint is free within a bounded wait. */
async function adminReleased(): Promise<boolean> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (await adminFree()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return await adminFree();
}

/** Stop the recorded owner, if any; resolves whether the admin endpoint was released. */
async function stopOwner(): Promise<boolean> {
  const owner = await readFile(path.join(stateDir, "proxy-owner.json"), "utf8").then((text) => JSON.parse(text) as { pid: number; birthSignature?: string }, () => undefined);
  if (!await signalFixtureProcess(owner, "SIGTERM", true)) await signalFixtureProcess(owner, "SIGTERM");
  return await adminReleased();
}

async function setUp(): Promise<void> {
  stateDir = await mkdtemp(path.join(tmpdir(), "devfn-proxy-activation-"));
  toolsDir = await mkdtemp(path.join(tmpdir(), "devfn-proxy-activation-tools-"));
  await writeFile(path.join(toolsDir, "fake-run.mjs"), fakeRun);
  // Like Caddy's validate, fail when a configured certificate file is missing.
  await writeFile(path.join(toolsDir, "check-certs.mjs"), `import { existsSync, readFileSync } from "node:fs";
for (const match of readFileSync(process.argv[2], "utf8").matchAll(/tls ("[^"]*") ("[^"]*")/g)) {
  if (![match[1], match[2]].every((file) => existsSync(JSON.parse(file)))) process.exit(1);
}
`);
  // `caddy adapt` of the committed Caddyfile and the live admin config.
  await writeFile(path.join(toolsDir, "adapted.json"), JSON.stringify({ admin: { listen: adminListen() } }));
  await writeFile(path.join(toolsDir, "admin.json"), JSON.stringify({ admin: { listen: adminListen() } }));
  await writeFile(path.join(toolsDir, "caddy"), `#!/bin/sh
case "$1" in
  version) exit 0;;
  reload) if [ -n "$DEVFN_TEST_REMOTE_REPAIR" ]; then
    cp "$DEVFN_TEST_REMOTE_REPAIR" "$DEVFN_TEST_ADMIN_CONFIG"
    echo reload >> "$DEVFN_TEST_REMOTE_REPAIR.calls"
  fi; exit 0;;
  validate) [ -z "$DEVFN_TEST_VALIDATE_CERTS" ] || exec "${process.execPath}" "${path.join(toolsDir, "check-certs.mjs")}" "$3"; exit 0;;
  adapt) cat "$DEVFN_TEST_ADAPTED"; exit 0;;
  run) exec "${process.execPath}" "${path.join(toolsDir, "fake-run.mjs")}" "$@";;
esac
exit 1
`, { mode: 0o700 });
  process.env.PATH = `${toolsDir}${path.delimiter}${originalEnv.PATH ?? ""}`;
  process.env.DEVFN_TEST_ADMIN_CONFIG = path.join(toolsDir, "admin.json");
  process.env.DEVFN_TEST_ADAPTED = path.join(toolsDir, "adapted.json");
}

async function tearDown(): Promise<void> {
  scan.unattributable = false;
  faults.ownerWrite = false;
  const released = await stopOwner();
  process.env = { ...originalEnv };
  await rm(stateDir, { recursive: true, force: true });
  await rm(toolsDir, { recursive: true, force: true });
  // A Caddy a fixture leaked would hold the listener ports for the next one.
  expect(released).toBe(true);
}

function adminTest(name: string, body: () => Promise<void>, skip = false): void {
  it.skipIf(skip)(name, async () => await withFileLock(caddyAdminLockPath(), async () => {
    expect.hasAssertions();
    await setUp();
    try { await body(); } finally { await tearDown(); }
  }, { timeoutMs: 120_000 }), 150_000);
}

function remoteConfig(previews: readonly ProxyRoute[], legacy = false): string {
  return JSON.stringify({ apps: { http: { servers: { srv0: { routes: previews.map((preview) => ({
    match: [{ host: [preview.hostname] }],
    handle: [{ handler: "subroute", routes: [{ handle: [{ handler: "reverse_proxy",
      upstreams: [{ dial: legacy ? "127.0.0.1:1" : `unix/${preview.remoteSocket}` }],
    }] }] }],
  })) } } } } });
}

adminTest("repairs two remote hostnames in one reload and leaves matching live routes alone", async () => {
  process.env.DEVFN_TEST_RUN_MODE = "pingback";
  const proxy = new CaddyProxyController(stateDir, undefined, undefined, async () => true);
  const serviceProcess = { pid: process.pid, birthSignature: (await processBirthSignature(process.pid))! };
  const [first, second] = await Promise.all(["first", "second"].map(async (name) => (await proxy.upsert([{
    ...route(name), tls: "internal", targetPort: REMOTE_LEGACY_TARGET_PORT, remotePreview: true,
    remoteSocket: `/tmp/devroll-gate-${name.padEnd(6, "0")}/http.sock`, serviceProcess,
  }]))[0]!));
  const adminFile = path.join(toolsDir, "admin.json");
  const routeFile = path.join(stateDir, "proxy-routes.json");
  const caddyfile = path.join(stateDir, "Caddyfile");
  await writeFile(adminFile, remoteConfig([first, second], true));
  await writeFile(caddyfile, "# old renderer\n");
  const originalRoutes = await readFile(routeFile, "utf8");
  process.env.DEVFN_TEST_REMOTE_REPAIR = path.join(toolsDir, "remote-repair.json");
  await writeFile(process.env.DEVFN_TEST_REMOTE_REPAIR, remoteConfig([first, second]));
  expect(await proxy.remoteRouteUsesSocket(first)).toBe(false);
  await Promise.all([proxy.repairRemoteRoute(first), proxy.repairRemoteRoute(second)]);
  expect(await proxy.remoteRouteUsesSocket(first)).toBe(true);
  expect(await proxy.remoteRouteUsesSocket(second)).toBe(true);
  expect(await readFile(caddyfile, "utf8")).toContain(`reverse_proxy unix/${first.remoteSocket}`);
  expect(await readFile(routeFile, "utf8")).toBe(originalRoutes);
  const writes = (await stat(routeFile, { bigint: true })).mtimeNs;
  await proxy.repairRemoteRoute(second);
  expect((await stat(routeFile, { bigint: true })).mtimeNs).toBe(writes);
  expect(await readFile(`${process.env.DEVFN_TEST_REMOTE_REPAIR}.calls`, "utf8")).toBe("reload\n");
});

adminTest("checks and repairs a remote route through the running owner's admin socket", async () => {
  process.env.DEVFN_TEST_RUN_MODE = "pingback";
  const proxy = new CaddyProxyController(stateDir, undefined, undefined, async () => true);
  const serviceProcess = { pid: process.pid, birthSignature: (await processBirthSignature(process.pid))! };
  const [preview] = await proxy.upsert([{
    ...route("socket"), tls: "internal", targetPort: REMOTE_LEGACY_TARGET_PORT, remotePreview: true,
    remoteSocket: "/tmp/devroll-gate-socket/http.sock", serviceProcess,
  }]);
  const owner = JSON.parse(await readFile(path.join(stateDir, "proxy-owner.json"), "utf8"));
  expect((await stat(owner.ports.adminSocket)).isSocket()).toBe(true);
  expect(await isPortAvailable(owner.ports.adminPort)).toBe(true);

  await writeFile(path.join(toolsDir, "admin.json"), "null");
  expect(await proxy.remoteRouteUsesSocket(preview!)).toBeUndefined();
  await writeFile(path.join(toolsDir, "admin.json"), remoteConfig([preview!], true));
  expect(await proxy.remoteRouteUsesSocket(preview!)).toBe(false);

  process.env.DEVFN_TEST_REMOTE_REPAIR = path.join(toolsDir, "remote-repair.json");
  await writeFile(process.env.DEVFN_TEST_REMOTE_REPAIR, remoteConfig([preview!]));
  await proxy.repairRemoteRoute(preview);
  expect(await proxy.remoteRouteUsesSocket(preview!)).toBe(true);
}, process.platform === "win32");

adminTest("does not commit a spawned Caddy whose admin answers but which exits before confirming its listeners", async () => {
  process.env.DEVFN_TEST_RUN_MODE = "exit-before-pingback";
  const proxy = new CaddyProxyController(stateDir, undefined, undefined, async () => true);
  await expect(proxy.upsert([route("fixture")])).rejects.toMatchObject({ code: "DEVFN_PROXY_RELOAD_FAILED" });
  await expect(access(path.join(stateDir, "proxy-routes.json"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(access(path.join(stateDir, "proxy-routes.pending.json"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(access(path.join(stateDir, "proxy-owner.json"))).rejects.toMatchObject({ code: "ENOENT" });
});

adminTest("commits a confirmed Caddy start and reports instance routes live only while its owner and listeners are", async () => {
  process.env.DEVFN_TEST_RUN_MODE = "pingback";
  let accepting = true;
  const proxy = new CaddyProxyController(stateDir, undefined, undefined, async () => accepting);
  const activated = await proxy.upsert([route("fixture")]);
  expect(await proxy.instanceRoutesLive("fixture", activated)).toBe(true);
  expect(await proxy.instanceRoutesLive("fixture", [{ ...activated[0], targetPort: 4101 }])).toBe(false);
  expect(await proxy.instanceRoutesLive("fixture", [])).toBe(false);
  expect(await proxy.instanceRoutesLive("unrouted", [])).toBe(true);
  accepting = false;
  expect(await proxy.instanceRoutesLive("fixture", activated)).toBe(false);
  accepting = true;
  // Accepting sockets alone do not prove the owner still serves these routes:
  // its live configuration must still be the committed one.
  await writeFile(path.join(toolsDir, "admin.json"), JSON.stringify({ admin: { listen: adminListen() }, apps: { http: { servers: {} } } }));
  expect(await proxy.instanceRoutesLive("fixture", activated)).toBe(false);
  await writeFile(path.join(toolsDir, "admin.json"), JSON.stringify({ admin: { listen: adminListen() } }));
  expect(await proxy.instanceRoutesLive("fixture", activated)).toBe(true);
  // A configuration that an earlier release rendered has no log options and error routes and serves the same routes.
  const config = await readFile(path.join(stateDir, "Caddyfile"), "utf8");
  const earlier = config.replace(/ {2}log \{\n[^]*?\n {2}\}\n/, "").replace(/ {2}handle_errors \{\n[^]*?\n {2}\}\n/g, "");
  expect(earlier).not.toMatch(/^ {2}(?:log|handle_errors) /m);
  await writeFile(path.join(stateDir, "Caddyfile"), earlier);
  expect(await proxy.instanceRoutesLive("fixture", activated)).toBe(true);
  await writeFile(path.join(stateDir, "Caddyfile"), "{\n}\n");
  expect(await proxy.instanceRoutesLive("fixture", activated)).toBe(false);
  await stopOwner();
  expect(await proxy.instanceRoutesLive("fixture", activated)).toBe(false);
});

adminTest("commits a confirmed Caddy start whose pingback connection stays open", async () => {
  process.env.DEVFN_TEST_RUN_MODE = "pingback-open";
  const proxy = new CaddyProxyController(stateDir, undefined, undefined, async () => true);
  const started = Date.now();
  const activated = await proxy.upsert([route("fixture")]);
  expect(Date.now() - started).toBeLessThan(8_000);
  expect(await proxy.instanceRoutesLive("fixture", activated)).toBe(true);
  await stopOwner();
});

adminTest("names the error before the stop of a Caddy that did not confirm its listeners, and records the log of one that did", async () => {
  process.env.DEVFN_TEST_RUN_MODE = "unconfirmed";
  const start = async (accepts: boolean) => await new CaddyProxyController(stateDir, undefined, undefined, async () => accepts).upsert([route("fixture")]);
  await expect(start(false)).rejects.toThrow(/ \{"level":"error","msg":"made-up earlier error"\}$/);
  process.env.DEVFN_TEST_RUN_MODE = "pingback";
  await expect(start(false)).rejects.toThrow(new RegExp(` Caddy gave no message that Devroll may show\\. Look whether the ports it uses \\(${proxyListenerPorts().httpPort}\\) are free, then start again\\.$`));
  await start(true);
  expect(JSON.parse(await readFile(path.join(stateDir, "proxy-owner.json"), "utf8"))).toMatchObject({ log: "proxy.log" });
});

for (const kind of ["stopped", "terminal", "legacy terminal", "running", "unverified", "clean", "unreadable"] as const) {
  adminTest(`keeps the expected supervisor record after activation with supervision off (${kind})`, async () => {
    const file = path.join(stateDir, "proxy-supervisor.json");
    const running = kind === "running" || kind === "unverified";
    const terminal = kind === "terminal" || kind === "legacy terminal";
    const live = running || terminal;
    const event = { at: new Date().toISOString(), code: 1, signal: null, detail: "fixture exit" };
    const record = {
      pid: live ? process.pid : 2_147_483_647,
      birthSignature: live && kind !== "unverified" ? await processBirthSignature(process.pid) : "fixture:identity",
      ...(kind === "terminal" ? { protocol: 2 } : {}),
      startedAt: event.at, updatedAt: event.at, state: running ? "watching" : "stopped",
      events: Array.from({ length: 21 }, () => kind === "clean" ? event : { ...event, lastLog: ["fixture line"] }),
      extra: { source: "fixture" },
    };
    const original = kind === "unreadable" ? "{" : JSON.stringify(record);
    await writeFile(file, original);
    await utimes(file, 1, 1);
    await new CaddyProxyController(stateDir, undefined, undefined, async () => true, undefined, { supervise: false })
      .upsert([route("fixture")]);
    if (kind === "stopped" || kind === "terminal") {
      expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ ...record, events: record.events.map(() => event) });
    } else {
      expect(await readFile(file, "utf8")).toBe(original);
      expect((await stat(file)).mtimeMs).toBe(1000);
    }
  });
}

adminTest("warns about an old log that cannot be deleted and still starts Caddy", async () => {
  const file = path.join(stateDir, "caddy.log");
  await writeFile(file, "fixture\n");
  faults.unlink = file;
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation((_message, callback) => {
    if (typeof callback === "function") callback();
    return true;
  });
  try {
    const proxy = new CaddyProxyController(stateDir, undefined, undefined, async () => true, undefined, { supervise: false });
    expect(await proxy.upsert([route("fixture")])).toHaveLength(1);
    expect(stderr.mock.calls.map(([message]) => message))
      .toEqual([`warning: The old proxy log ${JSON.stringify(file)} could not be deleted. The next start of the proxy tries again.\n`]);
  } finally {
    faults.unlink = "";
    stderr.mockRestore();
  }
});

for (const supervise of [true, false]) {
  adminTest(`deletes the old logs when Caddy starts and not at a route change (supervision ${supervise ? "on" : "off"})`, async () => {
    const proxy = new CaddyProxyController(stateDir, undefined, undefined, async () => true, undefined,
      { supervise, supervisorCommand: { command: process.execPath, args: ["-e", ""] } });
    const logs = [path.join(stateDir, "caddy.log"), path.join(stateDir, "caddy.log.1")];
    for (const file of logs) await writeFile(file, "fixture\n");
    const original = route("fixture");
    await proxy.upsert([original]);
    for (const file of logs) await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
    const owner = await readFile(path.join(stateDir, "proxy-owner.json"), "utf8");
    for (const file of logs) await writeFile(file, "fixture\n");
    await proxy.upsert([{ ...original, targetPort: 4101 }]);
    expect(await readFile(path.join(stateDir, "proxy-owner.json"), "utf8")).toBe(owner);
    for (const file of logs) expect(await readFile(file, "utf8")).toBe("fixture\n");
  });
}

adminTest("waits for a sibling's proxy transition before judging an instance's routes live", async () => {
  process.env.DEVFN_TEST_RUN_MODE = "pingback";
  let liveConfigCommitted = true;
  const proxy = new CaddyProxyController(stateDir, undefined, undefined, async () => true, async () => liveConfigCommitted);
  const activated = await proxy.upsert([route("fixture")]);
  expect(await proxy.instanceRoutesLive("fixture", activated)).toBe(true);
  let check: Promise<boolean> | undefined;
  await withFileLock(path.join(stateDir, "proxy.lock"), async () => {
    // A sibling reloaded Caddy and has not yet renamed its committed files,
    // so the live configuration differs from the committed one.
    liveConfigCommitted = false;
    check = proxy.instanceRoutesLive("fixture", activated);
    await new Promise((resolve) => setTimeout(resolve, 300));
    liveConfigCommitted = true;
  });
  expect(await check).toBe(true);
});

adminTest("accepts an owner hidden from socket inspection only when its live admin config is DevFn's committed config", async () => {
  process.env.DEVFN_TEST_RUN_MODE = "pingback";
  const { httpPort, httpsPort } = proxyListenerPorts();
  await new CaddyProxyController(stateDir, undefined, undefined, async () => true).upsert([route("fixture")]);
  scan.unattributable = true;
  const probed: number[] = [];
  const inspected = new CaddyProxyController(stateDir, undefined, undefined, async (port) => { probed.push(port); return true; });
  await expect(inspected.assertActivationReady([route("sibling")], "sibling")).resolves.toBeUndefined();
  // Only listeners of the committed TLS-off configuration count as owned;
  // HTTPS still has to be provably free.
  expect(probed).toContain(httpPort);
  expect(probed).not.toContain(httpsPort);
  probed.length = 0;
  await writeFile(path.join(toolsDir, "admin.json"), JSON.stringify({ admin: { listen: adminListen() }, apps: { foreign: {} } }));
  await expect(inspected.assertActivationReady([route("sibling")], "sibling")).rejects.toMatchObject({ code: "DEVFN_PROXY_OWNERSHIP_CONFLICT" });
  expect(probed).toEqual([]);
});

adminTest("closes its startup confirmation listener when the owner record cannot be written", async () => {
  process.env.DEVFN_TEST_RUN_MODE = "pingback";
  faults.ownerWrite = true;
  const createServer = net.createServer.bind(net);
  const servers: net.Server[] = [];
  const spy = vi.spyOn(net, "createServer").mockImplementation(((...args: Parameters<typeof net.createServer>) => {
    const server = createServer(...args);
    servers.push(server);
    return server;
  }) as typeof net.createServer);
  try {
    await expect(new CaddyProxyController(stateDir, undefined, undefined, async () => true).upsert([route("fixture")]))
      .rejects.toMatchObject({ code: "DEVFN_PROXY_RELOAD_FAILED" });
  } finally { spy.mockRestore(); }
  expect(servers.length).toBeGreaterThan(0);
  expect(servers.filter((server) => server.listening)).toEqual([]);
  await expect(access(path.join(stateDir, "proxy-routes.json"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await adminReleased()).toBe(true);
});

adminTest("returns a failed Caddy start only after the spawned Caddy and its listeners are gone", async () => {
  process.env.DEVFN_TEST_RUN_MODE = "slow-exit";
  const pidFile = path.join(toolsDir, "caddy.pid");
  const udp = dgram.createSocket("udp4");
  const udpPort = await new Promise<number>((resolve) => udp.bind(0, "127.0.0.1", () => resolve(udp.address().port)));
  await new Promise<void>((resolve) => udp.close(() => resolve()));
  Object.assign(process.env, { DEVFN_TEST_PID_FILE: pidFile, DEVFN_TEST_UDP_PORT: String(udpPort) });
  // The confirmed Caddy never accepts on its listener, so the start fails.
  await expect(new CaddyProxyController(stateDir, undefined, undefined, async () => false).upsert([route("fixture")]))
    .rejects.toMatchObject({ code: "DEVFN_PROXY_RELOAD_FAILED" });
  const pid = Number(await readFile(pidFile, "utf8"));
  expect(() => process.kill(pid, 0)).toThrow();
  expect(await isPortAvailable(udpPort, "udp", "127.0.0.1")).toBe(true);
  await expect(access(path.join(stateDir, "proxy-owner.json"))).rejects.toMatchObject({ code: "ENOENT" });
});

adminTest("preflights a sibling against activated certificate snapshots after their source files are gone", async () => {
  process.env.DEVFN_TEST_RUN_MODE = "pingback";
  process.env.DEVFN_TEST_VALIDATE_CERTS = "1";
  const sourceDir = await mkdtemp(path.join(tmpdir(), "devfn-proxy-activation-cert-"));
  try {
    const certificateFile = path.join(sourceDir, "source.crt.pem");
    const keyFile = path.join(sourceDir, "source.key.pem");
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyFile, "-out", certificateFile,
      "-days", "1", "-subj", "/CN=a.dev.example.test", "-addext", "subjectAltName=DNS:a.dev.example.test"], { stdio: "ignore" });
    const resolve = (async () => [{ address: "127.0.0.1", family: 4 }]) as never;
    const registration = await registerDomain(stateDir, { domain: "dev.example.test", projectId: "fixture", repositoryIdentity: sourceDir,
      tls: "certificate", certificateFile, keyFile }, resolve);
    const proxy = new CaddyProxyController(stateDir, resolve, undefined, async () => true);
    await proxy.upsert([{ id: "a", instanceId: "a", hostname: "a.dev.example.test", targetHost: "127.0.0.1", targetPort: 4101, tls: "certificate",
      registeredDomain: registration.domain, projectId: "fixture", repositoryIdentity: registration.repositoryIdentity, certificateFile, keyFile }]);
    await rm(certificateFile);
    await rm(keyFile);
    // Socket inspection would also see unrelated host listeners; the owner is
    // verified through its live configuration instead.
    scan.unattributable = true;
    await expect(proxy.assertActivationReady([route("sibling")], "sibling")).resolves.toBeUndefined();
  } finally { await rm(sourceDir, { recursive: true, force: true }); }
});
