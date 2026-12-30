import { execFileSync, spawn } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { caddyEnvironment, caddyRootCertificatePath, isPortAvailable, parseProxyOwner, proxyAdminAddress, proxyAdminSocket, proxyOwnerStatus, readProxyConfig, readProxyRootCertificate, requestedProxySettings, requestProxyAdmin, sameProxySettings, scanListenerState, type ProxyOwner } from "../../src/ports/index.js";
import { processBirthSignature } from "../../src/processes/index.js";
import { attach } from "../../src/proxy/attach.js";
import { CaddyProxyController, proxyPreflight, proxySettingsAccess, PROXY_RESTART_COMMAND, renderCaddyfile, type ProxyRoute } from "../../src/proxy/index.js";
import { ipv6LoopbackAvailable } from "../../src/proxy/domains.js";
import { prepareSocketFolder, usesOtherAuthority, volumesWithoutOwners } from "../../src/proxy/settings-access.js";
import { signalFixtureProcess } from "../../test-support/child-processes.mjs";
import { waitFor } from "./supervision-fixture.js";
import { cleanups, createProxyFixture, generateSelfSignedCert, requestThroughProxy, startUpstreamServer, tempDir } from "./attach-fixture.js";

const real = process.env.DEVFN_REAL_PROXY === "1" && process.platform !== "win32";
const mode = async (file: string): Promise<number> => (await lstat(file)).mode & 0o777;
const settings = requestedProxySettings();

describe("the socket file of the proxy settings", () => {
  it("does not exist on Windows, which keeps the admin port", () => {
    expect(proxyAdminSocket("/home/user/state", "win32")).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")("lies in a folder of its own in the state directory, and in the temporary directory when that path cannot be a socket", () => {
    expect(proxyAdminSocket("/home/user/.local/state/devfn", "linux")).toBe("/home/user/.local/state/devfn/caddy/admin.sock");
    for (const stateDir of [`/home/${"long/".repeat(20)}devfn`, "/home/a|b", "/home/{x}"]) {
      const socket = proxyAdminSocket(stateDir, "darwin")!;
      expect(path.basename(path.dirname(socket))).toMatch(/^devfn-[0-9a-f]{8}$/);
      expect(proxyAdminSocket(stateDir, "darwin")).toBe(socket);
    }
    expect(Buffer.byteLength(proxyAdminSocket(`/${"d".repeat(85)}`, "darwin")!)).toBeLessThanOrEqual(103);
    const saved = process.env.TMPDIR;
    try {
      process.env.TMPDIR = `/${"t".repeat(100)}`;
      expect(proxyAdminSocket("/home/{x}", "darwin")).toMatch(/^\/tmp\/devfn-[0-9a-f]{8}\/admin\.sock$/);
    } finally { if (saved === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = saved; }
  });

  it("is the only admin endpoint in the configuration, also with spaces in its path", () => {
    const config = renderCaddyfile([], false, { ...settings, adminSocket: "/home/a user/caddy/admin.sock" });
    expect(config).toContain('  admin "unix//home/a user/caddy/admin.sock"\n');
    expect(config).not.toContain(String(settings.adminPort));
  });

  it("tells an authority the record does not name from the one of this environment, and an unanswered question from both", async () => {
    const root = tempDir("devfn-authority-");
    const [here, there] = ["here", "there"].map((name) => ({ XDG_DATA_HOME: path.join(root, name) }));
    for (const env of [here!, there!]) {
      await mkdir(path.dirname(caddyRootCertificatePath(env)), { recursive: true });
      await writeFile(caddyRootCertificatePath(env), (await generateSelfSignedCert("authority.localhost", root, true)).cert);
    }
    const authority = caddyRootCertificatePath(there);
    expect(await usesOtherAuthority({ pid: 1, authority }, there!)).toBe(false);
    expect(await usesOtherAuthority({ pid: 1, authority }, here!)).toBe(true);
    // The same certificate reached another way, and none yet.
    await writeFile(authority, await readFile(caddyRootCertificatePath(here)));
    expect(await usesOtherAuthority({ pid: 1, authority }, here!)).toBe(false);
    await rm(authority);
    expect(await usesOtherAuthority({ pid: 1, authority }, here!)).toBe(false);
    // A relative data directory is the one of the folder this runs in.
    const relative = { XDG_DATA_HOME: path.relative(process.cwd(), here!.XDG_DATA_HOME) };
    expect(caddyRootCertificatePath(relative)).toBe(caddyRootCertificatePath(here));
    expect(await usesOtherAuthority({ pid: 1, authority: caddyRootCertificatePath(here) }, relative)).toBe(false);
    // An older record names none, so the running Caddy is asked once, and only a certificate is an answer.
    const same = JSON.stringify({ root_certificate: await readFile(caddyRootCertificatePath(here), "utf8") });
    const answers: Array<[status: number, body: string | undefined]> = [[200, same], [200, undefined], [200, "{}"], [200, "no JSON"], [404, same]];
    let asked = 0;
    const admin = http.createServer((_request, response) => { const [status, body] = answers[asked++]!; response.statusCode = status; if (body === undefined) response.destroy(); else response.end(body); });
    await new Promise<void>((resolve) => admin.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => { admin.closeAllConnections(); await new Promise<void>((resolve) => admin.close(() => resolve())); });
    const older = { pid: 1, ports: { ...settings, adminPort: (admin.address() as net.AddressInfo).port } };
    for (const other of [false, true, true, true, true]) expect(await usesOtherAuthority(older, here!)).toBe(other);
    expect(asked).toBe(answers.length);
    expect(caddyRootCertificatePath({ APPDATA: "/roaming" }, "win32")).toBe(path.resolve("/roaming", "Caddy", "pki", "authorities", "local", "root.crt"));
  });

  it.skipIf(process.platform === "win32")("starts Caddy with one absolute data directory, and leaves an environment alone that names one", () => {
    const linux = "/home/a/.local/share/caddy/pki/authorities/local/root.crt";
    const mac = "/home/a/Library/Application Support/Caddy/pki/authorities/local/root.crt";
    for (const env of [{ HOME: "/home/a", PATH: "/bin" }, { HOME: "/home/a", XDG_DATA_HOME: "/data" }]) {
      for (const platform of ["darwin", "linux"] as const) expect(caddyEnvironment(env, undefined, platform)).toEqual(env);
    }
    expect([caddyRootCertificatePath({ HOME: "/home/a" }, "linux"), caddyRootCertificatePath({ HOME: "/home/a" }, "darwin")]).toEqual([linux, mac]);
    // Without either variable the user's own home directory counts, not the folder this runs in.
    for (const env of [{}, { HOME: "" }]) expect(caddyEnvironment(env)).toEqual({ HOME: homedir() });
    expect(caddyRootCertificatePath({})).toBe(caddyRootCertificatePath({ HOME: homedir() }));
    expect(caddyEnvironment({ HOME: "/home/a", XDG_DATA_HOME: "data" })).toEqual({ HOME: "/home/a", XDG_DATA_HOME: path.resolve("data") });
    // A recorded authority leads back to the data directory it lies in.
    for (const env of [{}, { HOME: "/home/b" }, { HOME: "/home/b", XDG_DATA_HOME: "/other" }]) {
      expect(caddyRootCertificatePath(caddyEnvironment(env, linux, "linux"), "linux")).toBe(linux);
      expect(caddyRootCertificatePath(caddyEnvironment(env, mac, "darwin"), "darwin")).toBe(mac);
      const named = "/data/caddy/pki/authorities/local/root.crt";
      for (const platform of ["darwin", "linux"] as const) expect(caddyRootCertificatePath(caddyEnvironment(env, named, platform), platform)).toBe(named);
    }
    const windows = { Path: "C:\\bin" };
    expect(caddyEnvironment(windows, linux, "win32")).toBe(windows);
  });

  it("makes the admin port setting irrelevant, but not the other ports", () => {
    const running = { ...settings, adminSocket: "/state/caddy/admin.sock" };
    expect(sameProxySettings(running, { ...settings, adminPort: settings.adminPort + 1000 })).toBe(true);
    expect(sameProxySettings(running, { ...settings, httpPort: settings.httpPort + 1000 })).toBe(false);
    expect(sameProxySettings(settings, { ...settings, adminPort: settings.adminPort + 1000 })).toBe(false);
  });

  it.skipIf(process.platform === "win32")("is asked with an empty Host, the only one every Caddy version accepts there", async () => {
    const socket = proxyAdminSocket(tempDir("devfn-access-host-"))!;
    await mkdir(path.dirname(socket), { recursive: true, mode: 0o700 });
    const hosts: Array<string | undefined> = [];
    const server = http.createServer((request, response) => { hosts.push(request.headers.host); response.end("{}"); });
    await new Promise<void>((resolve) => server.listen(socket, resolve));
    cleanups.push(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });
    expect(await readProxyConfig({ ...settings, adminSocket: socket })).toEqual({ config: {} });
    expect(hosts).toEqual([""]);
  });

  it("has given no answer when it is longer than any configuration", async () => {
    const entry = `"${"r".repeat(1024 * 1024 - 3)}"`;
    let entries = 0;
    const server = http.createServer((_request, response) => { response.end(`[${Array.from({ length: entries }, () => entry).join(",")}]`); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); });
    const endpoint = { ...settings, adminPort: (server.address() as net.AddressInfo).port };
    for (const [length, status] of [[16, 200], [33, undefined]] as const) {
      entries = length;
      const answer = await requestProxyAdmin(endpoint, "/config/", 20_000);
      expect([answer?.status, answer?.body.length]).toEqual([status, status && length * 1024 * 1024 + 1]);
    }
  }, 45_000);

  it("leaves an owner record readable whose authority has no absolute place", () => {
    const authority = "/data/caddy/pki/authorities/local/root.crt";
    expect(parseProxyOwner(JSON.stringify({ pid: 1234, authority }))).toEqual({ pid: 1234, authority });
    for (const unusable of ["~/.local/share/caddy/root.crt", "", 7, null]) expect(parseProxyOwner(JSON.stringify({ pid: 1234, protocol: 2, authority: unusable }))).toEqual({ pid: 1234, protocol: 2 });
  });

  it("is refused in an owner record unless its path is absolute", () => {
    const record = (adminSocket: unknown) => JSON.stringify({ pid: 1234, ports: { ...settings, adminSocket } });
    expect(parseProxyOwner(record("/state/caddy/admin.sock")).ports?.adminSocket).toBe("/state/caddy/admin.sock");
    for (const invalid of ["admin.sock", 7, "", `/${"d".repeat(120)}/admin.sock`]) expect(() => parseProxyOwner(record(invalid))).toThrow("Invalid proxy owner record.");
  });
});

describe.skipIf(process.platform === "win32")("settings access without a proxy that can prove it", () => {
  it("refuses a socket folder outside the state directory that others could replace", async () => {
    const root = tempDir("devfn-access-folder-");
    const [stateDir, shared] = [path.join(root, "state"), path.join(root, "shared")];
    await Promise.all([mkdir(stateDir), mkdir(shared)]);
    await chmod(shared, 0o777);
    await expect(prepareSocketFolder(path.join(shared, "devfn", "admin.sock"), stateDir)).rejects.toThrow("has mode 0777");
    await chmod(shared, 0o1777);
    await prepareSocketFolder(path.join(shared, "devfn", "admin.sock"), stateDir);
    expect(await mode(path.join(shared, "devfn"))).toBe(0o700);
  });

  it("knows the volumes that ignore ownership from the list of mounted ones", () => {
    expect(volumesWithoutOwners([
      "/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)",
      "/dev/disk8s1 on /Volumes/My disk (1) (apfs, local, nodev, nosuid, journaled, noowners, nobrowse)",
      "/dev/disk9s1 on /Volumes/noowners (apfs, local, journaled)",
      "//user@host/on share on /Volumes/share (smbfs, noowners)",
    ].join("\n"))).toEqual(["/Volumes/My disk (1)", "/Volumes/share"]);
  });

  it("is open without a running proxy, for the proxy of an older version, and for one that does not answer", async () => {
    const stateDir = tempDir("devfn-access-");
    expect(await proxySettingsAccess(stateDir)).toMatchObject({ access: "open", reason: expect.stringContaining("No running") });
    const record = async (ports: object) => await writeFile(path.join(stateDir, "proxy-owner.json"), JSON.stringify({ pid: process.pid, birthSignature: await processBirthSignature(process.pid), ports }), { mode: 0o600 });
    await record(settings);
    expect(await proxySettingsAccess(stateDir)).toMatchObject({ access: "open", reason: expect.stringContaining("older") });
    await record({ ...settings, adminSocket: path.join(stateDir, "caddy", "admin.sock") });
    expect(await proxySettingsAccess(stateDir)).toMatchObject({ access: "open", reason: expect.stringContaining("The check failed") });
  });

  it("is part of what attach returns, with and without a route", async () => {
    const fixture = await createProxyFixture();
    const upstream = await startUpstreamServer();
    const handle = await attach({ name: "demo", port: upstream.port, stateDir: fixture.stateDir });
    cleanups.push(() => handle.release());
    expect(handle.settingsAccess).toBe("open");
    expect(await attach({ name: "other", port: upstream.port, stateDir: fixture.stateDir, plainNames: { ready: false, reason: "not set up" } })).toMatchObject({ fallback: true, settingsAccess: "open" });
  });

  it("points doctor at the restart command while an older version's proxy runs", async () => {
    const stateDir = tempDir("devfn-access-doctor-");
    await writeFile(path.join(stateDir, "proxy-owner.json"), JSON.stringify({ pid: process.pid, birthSignature: await processBirthSignature(process.pid), ports: settings }));
    expect(await proxyPreflight(stateDir, { listeners: [] })).toContainEqual(expect.objectContaining({ code: "DEVFN_PROXY_SETTINGS_PORT", severity: "info", message: expect.stringContaining(PROXY_RESTART_COMMAND) }));
  });
});

describe.skipIf(!real)("a real Caddy with proxy settings through a socket file", () => {
  const environment = { HOME: process.env.HOME, XDG_DATA_HOME: process.env.XDG_DATA_HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  afterEach(() => {
    for (const [key, value] of Object.entries(environment)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  });

  const owner = async (stateDir: string): Promise<ProxyOwner> => parseProxyOwner(await readFile(path.join(stateDir, "proxy-owner.json"), "utf8"));
  const stop = async (stateDir: string, signal: NodeJS.Signals): Promise<void> => {
    const recorded = await owner(stateDir).catch(() => undefined);
    if (!recorded) return;
    await signalFixtureProcess(recorded, signal, true);
    await waitFor(async () => await proxyOwnerStatus(recorded) !== "active");
  };

  async function setup(folder = "state") {
    const root = tempDir("devfn-sock-");
    const stateDir = path.join(root, folder);
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    process.env.XDG_DATA_HOME = path.join(root, "data");
    process.env.XDG_CONFIG_HOME = path.join(root, "config");
    const upstream = await startUpstreamServer();
    cleanups.push(async () => await stop(stateDir, "SIGTERM"));
    const route = (name: string): Omit<ProxyRoute, "updatedAt"> => ({ id: name, instanceId: name, hostname: `${name}.localhost`, targetHost: "127.0.0.1", targetPort: upstream.port, tls: "off" });
    const get = async (name: string) => (await requestThroughProxy({ port: settings.httpPort, host: `${name}.localhost`, tls: false })).status;
    return { stateDir, upstream, route, get, proxy: new CaddyProxyController(stateDir) };
  }

  /** Takes the HTTP port as soon as the stopped Caddy lets go of it, until released. */
  function takeHttpPort(): () => Promise<void> {
    const taker = net.createServer((connection) => connection.destroy());
    let waiting = true;
    taker.on("error", () => { if (waiting) setTimeout(take, 2); });
    const take = () => { if (waiting) taker.listen(settings.httpPort, "127.0.0.1"); };
    const release = async () => { waiting = false; if (taker.listening) await new Promise<void>((resolve) => taker.close(() => resolve())); };
    cleanups.push(release);
    take();
    return release;
  }

  /** A proxy as the versions before protocol 2 start it: a TCP admin port and an owner record without a protocol. */
  async function startOlderProxy(stateDir: string, route: Omit<ProxyRoute, "updatedAt">): Promise<ProxyOwner> {
    const routes = [{ ...route, updatedAt: "now" }];
    await writeFile(path.join(stateDir, "Caddyfile"), renderCaddyfile(routes, true, settings), { mode: 0o600 });
    await writeFile(path.join(stateDir, "proxy-routes.json"), JSON.stringify({ version: 1, routes }), { mode: 0o600 });
    const child = spawn("caddy", ["run", "--config", path.join(stateDir, "Caddyfile"), "--adapter", "caddyfile"], { detached: true, stdio: "ignore" });
    await waitFor(async () => await readProxyConfig(settings) !== undefined);
    const record = { pid: child.pid!, birthSignature: await processBirthSignature(child.pid!), startedAt: new Date().toISOString(), ports: settings };
    await writeFile(path.join(stateDir, "proxy-owner.json"), JSON.stringify(record), { mode: 0o600 });
    return record;
  }

  it("opens no admin port, keeps the file and its folder to the user, and changes routes through it", async () => {
    const { stateDir, proxy, route, get } = await setup();
    await chmod(stateDir, 0o775);
    await proxy.upsert([route("one")]);
    const socket = proxyAdminSocket(stateDir)!;
    const recorded = await owner(stateDir);
    expect(recorded).toMatchObject({ protocol: 2, ports: { ...settings, adminSocket: socket } });
    expect((await lstat(socket)).isSocket()).toBe(true);
    expect((await mode(socket)) & 0o177).toBe(0);
    expect(await mode(path.dirname(socket))).toBe(0o700);
    expect(await mode(stateDir)).toBe(0o755);
    for (const file of ["Caddyfile", "proxy-routes.json", "proxy-owner.json"]) expect(await mode(path.join(stateDir, file)), file).toBe(0o600);
    expect(await isPortAvailable(settings.adminPort)).toBe(true);
    const listeners = (await scanListenerState(false)).listeners.filter((item) => item.pid === recorded.pid && item.protocol === "tcp");
    expect([...new Set(listeners.map((item) => item.port))]).toEqual([settings.httpPort]);

    await proxy.assertActivationReady([route("two")], "two");
    const second = await proxy.upsert([route("two")]);
    expect(await proxy.instanceRoutesLive("two", second)).toBe(true);
    expect([await get("one"), await get("two")]).toEqual([200, 200]);
    await proxy.removeInstance("one");
    expect([await get("one"), await get("two")]).toEqual([404, 200]);
    expect((await owner(stateDir)).pid).toBe(recorded.pid);
    expect((await mode(socket)) & 0o177).toBe(0);
  }, 60_000);

  it("answers owner, and open as soon as a permission is wider or something answers on the admin port", async () => {
    const { stateDir, upstream } = await setup();
    const attached = async () => {
      const handle = await attach({ name: "demo", port: upstream.port, tls: "none", stateDir });
      await handle.release();
      return handle.settingsAccess;
    };
    expect(await attached()).toBe("owner");
    const socket = proxyAdminSocket(stateDir)!;
    const access = async () => await proxySettingsAccess(stateDir);
    expect(await access()).toEqual({ access: "owner" });
    for (const [file, wide] of [[socket, 0o666], [path.dirname(socket), 0o711], [stateDir, 0o770], [path.join(stateDir, "proxy-routes.json"), 0o620], [path.join(stateDir, "Caddyfile"), 0o602]] as const) {
      const before = await mode(file);
      await chmod(file, wide);
      expect(await access(), file).toMatchObject({ access: "open", reason: expect.stringContaining(path.basename(file)) });
      await chmod(file, before);
    }
    // The sticky bit protects the files that exist, not against new ones.
    await chmod(stateDir, 0o1777);
    expect(await access()).toMatchObject({ access: "open", reason: expect.stringContaining("mode 1777") });
    await chmod(stateDir, 0o700);
    // Caddy reads the certificates from here at every start.
    const copies = path.join(stateDir, "certificates");
    await mkdir(copies, { mode: 0o700 });
    await writeFile(path.join(copies, "copy.crt.pem"), "", { mode: 0o600 });
    expect(await access()).toEqual({ access: "owner" });
    for (const file of [copies, path.join(copies, "copy.crt.pem")]) {
      const before = await mode(file);
      await chmod(file, 0o777);
      expect(await access(), file).toMatchObject({ access: "open", reason: expect.stringContaining(path.basename(file)) });
      await chmod(file, before);
    }
    await rm(copies, { recursive: true });
    // These exist only at times, and count as soon as they do.
    for (const name of ["proxy-routes.pending.json", "domains.json"]) {
      const file = path.join(stateDir, name);
      await writeFile(file, "{}");
      await chmod(file, 0o666);
      expect(await access()).toMatchObject({ access: "open", reason: expect.stringContaining(name) });
      await chmod(file, 0o600);
      expect(await access()).toEqual({ access: "owner" });
      await rm(file);
    }
    for (const address of ["127.0.0.1", ...(await ipv6LoopbackAvailable() ? ["::1"] : [])]) {
      const listener = net.createServer((connection) => connection.destroy());
      await new Promise<void>((resolve) => listener.listen(settings.adminPort, address, resolve));
      expect(await access(), address).toMatchObject({ access: "open", reason: expect.stringContaining(String(settings.adminPort)) });
      await new Promise<void>((resolve) => listener.close(() => resolve()));
      expect(await access()).toEqual({ access: "owner" });
    }
    // A Caddy that was told to listen elsewhere says so itself.
    const load = http.request({ socketPath: socket, path: "/load", method: "POST", headers: { Host: "", "Content-Type": "application/json" } });
    const loaded = new Promise<void>((resolve, reject) => { load.once("response", (response) => { response.resume(); response.once("end", resolve); }); load.once("error", reject); });
    load.end(JSON.stringify({ admin: { listen: `127.0.0.1:${settings.adminPort}` } }));
    await loaded.catch(() => undefined);
    expect((await access()).access).toBe("open");
  }, 60_000);

  it("answers open when a link on the way to the state directory lies where others can replace it", async () => {
    const { stateDir, proxy, route } = await setup();
    await proxy.upsert([route("one")]);
    const shared = path.join(path.dirname(stateDir), "shared");
    await mkdir(shared);
    await symlink(stateDir, path.join(shared, "link"));
    expect(await proxySettingsAccess(path.join(shared, "link"))).toEqual({ access: "owner" });
    await chmod(shared, 0o777);
    expect(await proxySettingsAccess(path.join(shared, "link"))).toMatchObject({ access: "open", reason: expect.stringContaining("shared has mode 0777") });
    await chmod(shared, 0o1777);
    expect(await proxySettingsAccess(path.join(shared, "link"))).toEqual({ access: "owner" });
  }, 60_000);

  it.runIf(process.platform === "darwin")("sees access list entries that the mode does not show", async () => {
    const { stateDir, proxy, route } = await setup();
    const list = (change: string, entry: string, file: string) => execFileSync("/bin/chmod", [change, entry, file]);
    const inherited = "everyone allow write,add_file,delete_child,file_inherit,directory_inherit";
    list("+a", inherited, stateDir);
    await proxy.upsert([route("one")]);
    const socket = proxyAdminSocket(stateDir)!;
    expect(execFileSync("/bin/ls", ["-lde", path.dirname(socket), socket], { encoding: "utf8" })).not.toContain("everyone");
    expect(await mode(stateDir)).toBe(0o700);
    expect(await proxySettingsAccess(stateDir)).toMatchObject({ access: "open", reason: expect.stringContaining("access list entry for group:everyone") });
    execFileSync("/bin/chmod", ["-N", stateDir, ...["proxy-owner.json", "proxy-routes.json", "Caddyfile"].map((name) => path.join(stateDir, name))]);
    expect(await proxySettingsAccess(stateDir)).toEqual({ access: "owner" });
    for (const file of [socket, path.join(stateDir, "Caddyfile")]) {
      list("+a", "everyone allow write", file);
      expect(await proxySettingsAccess(stateDir), file).toMatchObject({ access: "open", reason: expect.stringContaining(path.basename(file)) });
      list("-a", "everyone allow write", file);
    }
    list("+a", "everyone allow read", stateDir);
    expect(await proxySettingsAccess(stateDir)).toEqual({ access: "owner" });
  }, 60_000);

  it("starts again over a socket file left by a killed Caddy", async () => {
    const { stateDir, proxy, route, get } = await setup();
    await proxy.upsert([route("one")]);
    const first = await owner(stateDir);
    await stop(stateDir, "SIGKILL");
    expect((await lstat(proxyAdminSocket(stateDir)!)).isSocket()).toBe(true);
    await proxy.upsert([route("two")]);
    expect((await owner(stateDir)).pid).not.toBe(first.pid);
    expect([await get("one"), await get("two")]).toEqual([200, 200]);
    expect(await proxySettingsAccess(stateDir)).toEqual({ access: "owner" });
  }, 60_000);

  it("keeps an older version's proxy running as it is until it is restarted, then moves it with its routes", async () => {
    const { stateDir, proxy, route, get, upstream } = await setup();
    const older = await startOlderProxy(stateDir, route("old"));
    const handle = await attach({ name: "demo", port: upstream.port, tls: "none", stateDir });
    cleanups.push(() => handle.release());
    expect(handle.settingsAccess).toBe("open");
    expect(await owner(stateDir)).toEqual(older);
    expect(await readProxyConfig(settings)).toMatchObject({ config: { admin: { listen: proxyAdminAddress(settings) } } });
    expect([await get("old"), await get("demo")]).toEqual([200, 200]);

    // A socket file somebody else uses is noticed before anything is stopped.
    const holder = net.createServer((connection) => connection.destroy());
    await mkdir(path.dirname(proxyAdminSocket(stateDir)!), { recursive: true, mode: 0o700 });
    await new Promise<void>((resolve) => holder.listen(proxyAdminSocket(stateDir)!, resolve));
    await expect(proxy.restart()).rejects.toMatchObject({ code: "DEVFN_PROXY_OWNERSHIP_CONFLICT", message: expect.stringContaining("nothing was stopped") });
    await new Promise<void>((resolve) => holder.close(() => resolve()));
    expect([await proxyOwnerStatus(older), await get("old"), await get("demo")]).toEqual(["active", 200, 200]);

    expect(await proxy.restart()).toMatchObject({ outcome: "started" });
    expect(await proxyOwnerStatus(older)).not.toBe("active");
    expect([await get("old"), await get("demo")]).toEqual([200, 200]);
    expect(await isPortAvailable(settings.adminPort)).toBe(true);
    expect(await proxySettingsAccess(stateDir)).toEqual({ access: "owner" });
  }, 60_000);

  it("says how to start the proxy again when a restart cannot, and then starts it with its routes", async () => {
    const { stateDir, proxy, route, get } = await setup();
    await proxy.upsert([route("one")]);
    const release = takeHttpPort();
    // The next shell may not have the port settings of the one that started the proxy.
    const other = new CaddyProxyController(stateDir, undefined, undefined, undefined, undefined, { env: { ...process.env, DEVFN_PROXY_HTTP_PORT: String(settings.httpsPort), DEVFN_PROXY_HTTPS_PORT: String(settings.httpPort) } });
    const invalid = new CaddyProxyController(stateDir, undefined, undefined, undefined, undefined, { env: { ...process.env, DEVFN_PROXY_HTTP_PORT: "abc" } });
    await expect(other.restart()).rejects.toMatchObject({ code: "DEVFN_PROXY_RELOAD_FAILED", message: expect.stringContaining(`the programs behind them still run. To start it again, run: ${PROXY_RESTART_COMMAND}`) });
    await expect(invalid.restart()).rejects.toMatchObject({ code: "DEVFN_PROXY_RELOAD_FAILED" });
    await release();
    expect(await invalid.restart()).toMatchObject({ outcome: "started" });
    expect(await get("one")).toBe(200);
  }, 60_000);

  it("restarts on the ports it had, whatever the port settings of the shell say", async () => {
    const { stateDir, proxy, route, get } = await setup();
    await proxy.upsert([route("one")]);
    const before = await owner(stateDir);
    const other = new CaddyProxyController(stateDir, undefined, undefined, undefined, undefined, { env: { ...process.env, DEVFN_PROXY_HTTP_PORT: "abc" } });
    expect(await other.restart()).toMatchObject({ outcome: "started" });
    const after = await owner(stateDir);
    expect(after.pid).not.toBe(before.pid);
    expect(after.ports).toEqual(before.ports);
    expect(await get("one")).toBe(200);
  }, 60_000);

  it("keeps its routes and its authority with a relative data directory, also after a crash and a restart", async () => {
    const { stateDir, proxy, route, get } = await setup();
    const authority = caddyRootCertificatePath();
    process.env.XDG_DATA_HOME = path.relative(process.cwd(), process.env.XDG_DATA_HOME!);
    await proxy.upsert([route("one")]);
    await proxy.upsert([route("two")]);
    expect([await get("one"), await get("two"), (await owner(stateDir)).authority]).toEqual([200, 200, authority]);
    await stop(stateDir, "SIGKILL");
    expect(await proxy.restart()).toMatchObject({ outcome: "started" });
    expect(await proxy.restart()).toMatchObject({ outcome: "started" });
    expect([await get("one"), await get("two"), (await owner(stateDir)).authority]).toEqual([200, 200, authority]);
  }, 60_000);

  it.each(["HOME", "XDG_DATA_HOME"])("keeps the authority of an older version's proxy that %s leads to", async (variable) => {
    const { stateDir, proxy, route, get } = await setup();
    const root = path.dirname(stateDir);
    if (variable === "HOME") { process.env.HOME = path.join(root, "home"); delete process.env.XDG_DATA_HOME; }
    await startOlderProxy(stateDir, route("one"));
    const before = await readProxyRootCertificate(settings);
    expect(before).toContain("BEGIN CERTIFICATE");
    expect(await proxy.restart()).toMatchObject({ outcome: "started" });
    const { authority, ports } = await owner(stateDir);
    expect(authority!.startsWith(path.join(root, variable === "HOME" ? "home" : "data"))).toBe(true);
    expect([await get("one"), await readProxyRootCertificate(ports!), await readFile(authority!, "utf8")]).toEqual([200, before, before]);
  }, 60_000);

  it.each(["neither variable", "a relative path"])("keeps one authority with %s, also when it is started again from another folder and shell", async (kind) => {
    const { stateDir, route, get } = await setup();
    const root = path.dirname(stateDir);
    const [here, there] = [path.join(root, "here"), path.join(root, "there")];
    await Promise.all([mkdir(here), mkdir(there)]);
    const saved = process.cwd();
    process.env.HOME = path.join(root, "home");
    const env = { ...process.env };
    delete env.HOME;
    delete env.XDG_DATA_HOME;
    if (kind === "a relative path") env.XDG_DATA_HOME = "data";
    const controller = (own: NodeJS.ProcessEnv) => new CaddyProxyController(stateDir, undefined, undefined, undefined, undefined, { env: own });
    try {
      process.chdir(here);
      const expected = kind === "a relative path" ? path.join(process.cwd(), "data", "caddy") : path.join(root, "home");
      await controller(env).upsert([route("one")]);
      const first = await owner(stateDir);
      expect(first.authority!.startsWith(expected)).toBe(true);
      const certificate = await readProxyRootCertificate(first.ports!);
      expect(certificate).toBe(await readFile(first.authority!, "utf8"));
      expect((await readdir(here)).filter((name) => name === "caddy")).toEqual([]);

      // As a supervisor does it that a shell with another data directory started later.
      process.chdir(there);
      await stop(stateDir, "SIGKILL");
      expect(await controller({ ...env, XDG_DATA_HOME: path.join(root, "other") }).restartIfStopped()).toMatchObject({ outcome: "started" });
      const second = await owner(stateDir);
      expect([second.authority, await readProxyRootCertificate(second.ports!), await get("one")]).toEqual([first.authority, certificate, 200]);

      // From here a relative path is another directory, and the user's home directory still the same one.
      await writeFile(path.join(stateDir, "proxy-routes.json"), JSON.stringify({ version: 1, routes: [{ ...route("one"), tls: "internal", updatedAt: "now" }] }), { mode: 0o600 });
      if (kind === "a relative path") {
        await expect(controller(env).restart()).rejects.toMatchObject({ code: "DEVFN_PROXY_SETTINGS_CONFLICT", message: expect.stringContaining(path.dirname(first.authority!)) });
        expect(await get("one")).toBe(200);
      } else expect(await usesOtherAuthority(second, env)).toBe(false);
    } finally { process.chdir(saved); }
  }, 60_000);

  it("does not restart local HTTPS names from a shell in which Caddy has another certificate authority", async () => {
    const { stateDir, proxy, route, get } = await setup();
    const older = await startOlderProxy(stateDir, route("one"));
    // Caddy makes its authority when it is asked for it.
    expect(await readProxyRootCertificate(settings)).toContain("BEGIN CERTIFICATE");
    const elsewhere = new CaddyProxyController(stateDir, undefined, undefined, undefined, undefined, { env: { ...process.env, XDG_DATA_HOME: path.join(path.dirname(stateDir), "elsewhere") } });
    await writeFile(path.join(stateDir, "proxy-routes.json"), JSON.stringify({ version: 1, routes: [{ ...route("one"), tls: "internal", updatedAt: "now" }] }), { mode: 0o600 });
    await expect(elsewhere.restart()).rejects.toMatchObject({ code: "DEVFN_PROXY_SETTINGS_CONFLICT", message: expect.stringContaining("Nothing was stopped") });
    expect([await proxyOwnerStatus(older), await get("one")]).toEqual(["active", 200]);
    const routes = async (tls: "off" | "internal") => { await writeFile(path.join(stateDir, "proxy-routes.json"), JSON.stringify({ version: 1, routes: [{ ...route("one"), tls, updatedAt: "now" }] }), { mode: 0o600 }); };
    await routes("off");
    expect(await proxy.restart()).toMatchObject({ outcome: "started" });
    expect(await get("one")).toBe(200);
    // This version's record says where the authority is, also after Caddy has stopped.
    const recorded = await owner(stateDir);
    expect(recorded.authority).toBe(caddyRootCertificatePath());
    await routes("internal");
    await expect(elsewhere.restart()).rejects.toMatchObject({ code: "DEVFN_PROXY_SETTINGS_CONFLICT", message: expect.stringContaining(path.dirname(recorded.authority!)) });
    expect([await proxyOwnerStatus(recorded), await get("one")]).toEqual(["active", 200]);
    await stop(stateDir, "SIGKILL");
    await expect(elsewhere.restart()).rejects.toMatchObject({ code: "DEVFN_PROXY_SETTINGS_CONFLICT", message: expect.stringContaining("Nothing was started") });
  }, 60_000);

  it("rolls back the journal an older version leaves when it cannot reach the socket file", async () => {
    const { stateDir, proxy, route, get } = await setup();
    await proxy.upsert([route("one")]);
    const pending = JSON.parse(await readFile(path.join(stateDir, "proxy-routes.json"), "utf8")) as { routes: object[] };
    pending.routes.push({ ...route("older"), updatedAt: "now" });
    await writeFile(path.join(stateDir, "proxy-routes.pending.json"), JSON.stringify(pending), { mode: 0o600 });
    await writeFile(path.join(stateDir, "proxy-routes.pending.uncertain"), "", { mode: 0o600 });
    await proxy.upsert([route("two")]);
    expect([await get("one"), await get("two"), await get("older")]).toEqual([200, 200, 404]);
    for (const name of ["proxy-routes.pending.json", "proxy-routes.pending.uncertain"]) await expect(lstat(path.join(stateDir, name))).rejects.toMatchObject({ code: "ENOENT" });
  }, 60_000);

  it("removes the socket file when a restart finds no route left", async () => {
    const { stateDir, proxy, route } = await setup();
    await proxy.upsert([route("one")]);
    const running = await owner(stateDir);
    await proxy.removeInstance("one");
    expect(await proxy.restart()).toEqual({ outcome: "no-routes" });
    expect(await proxyOwnerStatus(running)).not.toBe("active");
    await expect(lstat(proxyAdminSocket(stateDir)!)).rejects.toMatchObject({ code: "ENOENT" });
  }, 60_000);

  it("leaves a file or another program's socket at the socket's path alone, and starts nothing", async () => {
    const { stateDir, proxy, route } = await setup();
    const socket = proxyAdminSocket(stateDir)!;
    await mkdir(path.dirname(socket), { mode: 0o700 });
    await writeFile(socket, "kept");
    await expect(proxy.upsert([route("one")])).rejects.toMatchObject({ code: "DEVFN_PROXY_OWNERSHIP_CONFLICT", message: expect.stringContaining("is not a socket") });
    expect(await readFile(socket, "utf8")).toBe("kept");
    await rm(socket);
    const silent = net.createServer((connection) => connection.destroy());
    await new Promise<void>((resolve) => silent.listen(socket, resolve));
    cleanups.push(async () => { await new Promise<void>((resolve) => silent.close(() => resolve())); });
    await expect(proxy.upsert([route("one")])).rejects.toMatchObject({ code: "DEVFN_PROXY_OWNERSHIP_CONFLICT", message: expect.stringContaining("already running on socket file") });
    expect((await lstat(socket)).isSocket()).toBe(true);
    await expect(owner(stateDir)).rejects.toMatchObject({ code: "ENOENT" });
  }, 60_000);

  it("refuses a folder that is a link, and starts nothing", async () => {
    const { stateDir, proxy, route } = await setup();
    const elsewhere = path.join(path.dirname(stateDir), "elsewhere");
    await mkdir(elsewhere);
    await symlink(elsewhere, path.dirname(proxyAdminSocket(stateDir)!));
    await expect(proxy.upsert([route("one")])).rejects.toMatchObject({ code: "DEVFN_PROXY_OWNERSHIP_CONFLICT" });
    await expect(owner(stateDir)).rejects.toMatchObject({ code: "ENOENT" });
  }, 60_000);

  it("compares the authority of an older version's proxy also when it serves no HTTPS name", async () => {
    const { stateDir, route, get } = await setup();
    const older = await startOlderProxy(stateDir, route("one"));
    const from = (folder: string) => new CaddyProxyController(stateDir, undefined, undefined, undefined, undefined, { env: { ...process.env, XDG_DATA_HOME: path.join(path.dirname(stateDir), folder) } });
    await expect(from("other").restart()).rejects.toMatchObject({ code: "DEVFN_PROXY_SETTINGS_CONFLICT", message: expect.stringContaining("Nothing was stopped") });
    expect([await proxyOwnerStatus(older), await get("one")]).toEqual(["active", 200]);
    expect(await from("data").restart()).toMatchObject({ outcome: "started" });
    expect([(await owner(stateDir)).authority, await get("one")]).toEqual([caddyRootCertificatePath(), 200]);
  }, 60_000);

  it("keeps the compared authority of an older version's proxy when the start after it fails, and stops nothing it cannot record", async () => {
    const { stateDir, proxy, route, get } = await setup();
    const older = await startOlderProxy(stateDir, route("one"));
    await mkdir(path.join(stateDir, "proxy-owner.json.new"));
    await expect(proxy.restart()).rejects.toMatchObject({ code: "DEVFN_PROXY_RELOAD_FAILED", message: expect.stringContaining("nothing was stopped") });
    expect([await proxyOwnerStatus(older), await get("one")]).toEqual(["active", 200]);
    await rm(path.join(stateDir, "proxy-owner.json.new"), { recursive: true });
    const release = takeHttpPort();
    await expect(proxy.restart()).rejects.toMatchObject({ code: "DEVFN_PROXY_RELOAD_FAILED", message: expect.stringContaining("is stopped now") });
    await release();
    // The next try comes from a shell with another data directory, and nobody is left to ask.
    const other = new CaddyProxyController(stateDir, undefined, undefined, undefined, undefined, { env: { ...process.env, XDG_DATA_HOME: path.join(path.dirname(stateDir), "other") } });
    expect(await other.restart()).toMatchObject({ outcome: "started" });
    const { authority, ports } = await owner(stateDir);
    expect([authority, await readProxyRootCertificate(ports!), await get("one")]).toEqual([caddyRootCertificatePath(), await readFile(caddyRootCertificatePath(), "utf8"), 200]);
  }, 60_000);

  it("leaves no Caddy running when its owner record cannot be written or cleaned up", async () => {
    const { stateDir, proxy, route, get } = await setup();
    const record = path.join(stateDir, "proxy-owner.json.new");
    await mkdir(record);
    await writeFile(path.join(record, "notes"), "kept");
    await expect(proxy.upsert([route("one")])).rejects.toMatchObject({ code: "DEVFN_PROXY_RELOAD_FAILED", message: expect.stringContaining("owner record") });
    expect([await isPortAvailable(settings.httpPort), await readFile(path.join(record, "notes"), "utf8")]).toEqual([true, "kept"]);
    await rm(record, { recursive: true });
    await proxy.upsert([route("one")]);
    expect(await get("one")).toBe(200);
  }, 60_000);

  it("stops nothing and keeps a file that lies where the running Caddy had its socket file", async () => {
    const { stateDir, proxy, route, get } = await setup("d".repeat(90));
    const saved = process.env.TMPDIR;
    // Short enough for a socket; the shell of the restart has another temporary directory.
    const short = await mkdtemp("/tmp/devfn-t-");
    try {
      process.env.TMPDIR = short;
      await proxy.upsert([route("one")]);
      const before = await owner(stateDir);
      const socket = before.ports!.adminSocket!;
      if (saved === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = saved;
      expect([socket.startsWith(short), proxyAdminSocket(stateDir) === socket]).toEqual([true, false]);
      await rm(socket);
      await writeFile(socket, "kept");
      await expect(proxy.restart()).rejects.toMatchObject({ code: "DEVFN_PROXY_OWNERSHIP_CONFLICT", message: expect.stringContaining(`${socket} is not Caddy's socket file any more`) });
      expect([await readFile(socket, "utf8"), await proxyOwnerStatus(before), await get("one")]).toEqual(["kept", "active", 200]);
      await rm(socket);
      expect(await proxy.restart()).toMatchObject({ outcome: "started" });
      expect([(await owner(stateDir)).ports!.adminSocket, await get("one")]).toEqual([proxyAdminSocket(stateDir), 200]);
    } finally {
      if (saved === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = saved;
      await rm(short, { recursive: true, force: true });
    }
  }, 60_000);

  it("works in a state directory whose path is too long for a socket", async () => {
    const { stateDir, proxy, route, get } = await setup("d".repeat(90));
    await proxy.upsert([route("one")]);
    const socket = (await owner(stateDir)).ports!.adminSocket!;
    expect(socket.startsWith(stateDir)).toBe(false);
    expect(await get("one")).toBe(200);
    expect(await proxySettingsAccess(stateDir)).toEqual({ access: "owner" });
  }, 60_000);
});
