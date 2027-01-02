import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { requestedProxySettings, withFileLock } from "../../src/ports/index.js";
import { CaddyProxyController, readSupervisorRecord, runProxySupervisor, type ProxyRoute } from "../../src/proxy/index.js";
import { processBirthSignature } from "../../src/processes/index.js";
import { PREVIEW_STOPPED_HEADER } from "../../src/remote/freshness.js";
import { signalFixtureProcess } from "../../test-support/child-processes.mjs";
import { caddyAdminLockPath } from "../../test-support/shared-locks.mjs";
import { waitFor } from "./supervision-fixture.js";

/** Whether Caddy writes the reason of a failed start to its log. */
const NEWER = process.env.DEVFN_REAL_PROXY === "1" && !/^v2\.(?:[0-9]|10)\./.test(execFileSync("caddy", ["version"], { encoding: "utf8" }));
const VALUE = "test-answer-value";
const OK = "HTTP/1.1 200 OK\r\n";
/** An answer that Caddy cannot read, and what it still writes about it. */
const answers: Array<[message: string, answer: string]> = [
  ["malformed MIME header line", `${OK}X(Token): ${VALUE}\r\n\r\n`],
  ["malformed MIME header", `${OK}${VALUE}\r\n\r\n`],
  ["malformed MIME header initial line", `${OK} ${VALUE}: a\r\n\r\n`],
  ["malformed HTTP response", `${VALUE}\r\n\r\n`],
  ["malformed HTTP status code", `HTTP/1.1 ${VALUE}\r\n\r\n`],
  ["malformed HTTP version", `HTTP/${VALUE} 200 OK\r\n\r\n`],
  ["bad Content-Length", `${OK}Content-Length: ${VALUE}\r\n\r\n`],
  ["multiple Content-Length headers", `${OK}Content-Length: 1\r\nContent-Length: ${VALUE}\r\n\r\n`],
  ["unsupported transfer encoding", `${OK}Transfer-Encoding: ${VALUE}\r\n\r\n`],
  ["too many transfer encodings", `${OK}Transfer-Encoding: chunked\r\nTransfer-Encoding: ${VALUE}\r\n\r\n`],
  ["malformed MIME header line", `${OK}Transfer-Encoding: chunked\r\nTrailer: X-T\r\n\r\n0\r\nX(T): ${VALUE}\r\n\r\n`],
];

describe.skipIf(process.env.DEVFN_REAL_PROXY !== "1")("local proxy: its log with the real Caddy", () => {
  let stateDir: string, target: net.Server, answer: string, release: () => void, locked: Promise<void>;
  const sockets = new Set<net.Socket>();
  const original = { XDG_DATA_HOME: process.env.XDG_DATA_HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  const supervisors: Array<() => Promise<void>> = [];

  beforeEach(async () => {
    await new Promise<void>((ready) => { locked = withFileLock(caddyAdminLockPath(), async () => { ready(); await new Promise<void>((done) => { release = done; }); }, { timeoutMs: 120_000 }); });
    stateDir = await mkdtemp(path.join(os.tmpdir(), "devfn-caddy-log-"));
    process.env.XDG_DATA_HOME = path.join(stateDir, "home", "data");
    process.env.XDG_CONFIG_HOME = path.join(stateDir, "home", "config");
    target = net.createServer((socket) => {
      sockets.add(socket);
      socket.on("error", () => undefined).on("data", (request) => { socket.write(answers[Number(/\/answer-(\d+)/.exec(String(request))?.[1])]?.[1] ?? answer); if (!answer.includes(" 304 ")) socket.end(); });
    });
    await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
  }, 130_000);

  afterEach(async () => {
    for (const stop of supervisors.splice(0)) await stop();
    await signalFixtureProcess(await owner().catch(() => undefined), "SIGTERM", true);
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => target.close(() => resolve()));
    for (const [key, value] of Object.entries(original)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    await rm(stateDir, { recursive: true, force: true });
    release();
    await locked;
  }, 30_000);

  const owner = async () => JSON.parse(await readFile(path.join(stateDir, "proxy-owner.json"), "utf8")) as { pid: number; birthSignature?: string; ports?: { adminSocket?: string } };
  const file = async (name: string) => await readFile(path.join(stateDir, name), "utf8").catch(() => "");
  /** With supervision, the test runs the supervisor itself. */
  const controller = (supervised: boolean) => new CaddyProxyController(stateDir, undefined, undefined, undefined, undefined,
    { supervise: false, ...(supervised ? { onCaddySpawned: () => undefined } : {}) });
  const routes = (): Array<Omit<ProxyRoute, "updatedAt">> => [
    { id: "plain", instanceId: "fixture", hostname: "plain.localhost", targetHost: "127.0.0.1", targetPort: (target.address() as net.AddressInfo).port, tls: "off" },
    { id: "path", instanceId: "fixture", hostname: "path.localhost", path: "/api", targetHost: "127.0.0.1", targetPort: (target.address() as net.AddressInfo).port, tls: "off" },
  ];
  const supervise = (pollMs: number) => {
    const abort = new AbortController();
    const running = runProxySupervisor(stateDir, { signal: abort.signal, pollMs, backoffBaseMs: 10,
      createController: (onCaddySpawned) => new CaddyProxyController(stateDir, undefined, undefined, undefined, undefined, { supervise: false, onCaddySpawned }) });
    supervisors.push(async () => { abort.abort(); await running; });
  };
  const get = async (host: string, address: string): Promise<number | undefined> => await new Promise((resolve) => {
    http.get({ host: "127.0.0.1", port: requestedProxySettings().httpPort, path: address, agent: false, headers: { host: host, "x-made-up": "test-request-value" } },
      (response) => { response.on("error", () => resolve(response.statusCode)).on("end", () => resolve(response.statusCode)).resume(); }).on("error", () => resolve(undefined));
  });
  /** Every file in the state directory itself, also those that are not expected. */
  const everything = async () => (await Promise.all((await readdir(stateDir, { withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => file(entry.name)))).join("\n");

  // Caddy asks again for 10 seconds after an answer that it cannot read, so all requests run at once.
  it("writes the reason of each unreadable answer without the part that it quotes", async () => {
    answer = "";
    await controller(false).upsert(routes());
    await Promise.all(answers.flatMap(([message, text], index) => ([["plain.localhost", `/answer-${index}`], ["path.localhost", `/api/answer-${index}`]] as const).map(async ([host, address]) => {
      // The error in the trailer comes after the answer began; Caddy 2.10 closes the connection before it sends a status.
      expect(text.includes("Trailer") ? [200, undefined] : [502], message).toContain(await get(host, `${address}?code=test-query-value`));
    })));
    // A line names the host and the client, and not the path: each message stands once for each answer with it, at each host.
    for (const host of ["plain.localhost", "path.localhost"]) for (const [message] of answers) await waitFor(async () => (await file("proxy.log")).split("\n")
      .filter((line) => line.includes(`"host":"${host}`) && line.includes('"client_ip":"127.0.0.1"') && line.includes(`${message}"`)).length >= answers.filter(([other]) => other === message).length);
    expect(await everything()).not.toMatch(/test-(?:answer|query|request)-value|answer-\d/);
  }, 40_000);

  it.skipIf(process.platform === "win32")("shows the page of a stopped preview and keeps the request out of the log", async () => {
    answer = `${OK}Content-Length: 2\r\n\r\nok`;
    const gateDir = await mkdtemp("/tmp/devroll-gate-");
    const gate = net.createServer((socket) => target.emit("connection", socket));
    try {
      const remoteSocket = path.join(gateDir, "http.sock");
      await new Promise<void>((resolve) => gate.listen(remoteSocket, resolve));
      const remote = { instanceId: "remote", targetHost: "127.0.0.1" as const, targetPort: 1, tls: "internal" as const, remotePreview: true as const,
        serviceProcess: { pid: process.pid, birthSignature: (await processBirthSignature(process.pid))! } };
      await controller(false).upsert(routes());
      await controller(false).upsert([{ ...remote, id: "remote", hostname: "remote.localhost", remoteSocket }]);
      await controller(false).upsert([{ ...remote, id: "legacy", instanceId: "legacy", hostname: "legacy.localhost" }]);
      const ca = await readFile(path.join(process.env.XDG_DATA_HOME!, "caddy", "pki", "authorities", "local", "root.crt"));
      const visit = async (host: string, address: string) => await new Promise<{ status?: number; stopped: boolean; body: string }>((resolve, reject) => {
        https.get({ host: "127.0.0.1", port: requestedProxySettings().httpsPort, servername: host, ca, path: address, agent: false, headers: { host, "x-made-up": "test-request-value" } }, (response) => {
          let body = "";
          response.on("data", (chunk) => { body += String(chunk); }).on("error", reject)
            .on("end", () => resolve({ status: response.statusCode, stopped: response.headers[PREVIEW_STOPPED_HEADER] === "1", body }));
        }).on("error", reject);
      });
      const page = { status: 503, stopped: true, body: expect.stringContaining("This preview has stopped on this computer.") };
      // Caddy takes a moment to issue a certificate; until then a TLS handshake with that host fails.
      for (const host of ["remote.localhost", "legacy.localhost"]) await waitFor(async () => await visit(host, "/test-path-value").then(() => true, () => false));
      expect(await visit("remote.localhost", "/test-path-value")).toEqual({ status: 200, stopped: false, body: "ok" });
      expect(await visit("legacy.localhost", "/test-path-value?code=test-query-value")).toEqual(page);
      // An answer that Caddy cannot read, from a preview and from an app beside it.
      expect(await visit("remote.localhost", "/answer-0/test-path-value?code=test-query-value")).toEqual(page);
      expect(await get("plain.localhost", "/answer-0/test-path-value?code=test-query-value")).toBe(502);
      await new Promise<void>((resolve) => { gate.close(() => resolve()); for (const socket of sockets) socket.destroy(); });
      expect(await visit("remote.localhost", "/test-path-value?code=test-query-value")).toEqual(page);
      await waitFor(async () => (await file("proxy.log")).split("\n").some((line) => line.includes('"host":"plain.localhost') && line.includes(`${answers[0]![0]}"`)));
      expect(await everything()).not.toMatch(/test-(?:answer|query|request|path)-value|answer-\d/);
    } finally {
      if (gate.listening) gate.close();
      await rm(gateDir, { recursive: true, force: true });
    }
  }, 40_000);

  it.each(["on", "off"])("keeps nothing of 500 answers with unexpected further bytes (supervision %s)", async (supervision) => {
    answer = `HTTP/1.1 304 Not Modified\r\n\r\n${VALUE}`;
    await controller(supervision === "on").upsert(routes());
    const pollMs = 250;
    if (supervision === "on") {
      supervise(pollMs);
      await waitFor(async () => (await readSupervisorRecord(stateDir))?.state === "watching");
    }
    for (let round = 0; round < 20; round += 1) for (const status of await Promise.all(Array.from({ length: 25 }, () => get("plain.localhost", "/")))) expect(status).toBe(304);
    await new Promise((resolve) => setTimeout(resolve, 2 * pollMs + 100));
    expect(await file("proxy.log")).toContain("admin endpoint started");
    expect(await everything()).not.toContain(VALUE);
    expect(await everything()).not.toContain("Unsolicited");
  }, 60_000);

  it("says why Caddy did not start when its HTTP port is taken", async () => {
    const blocker = net.createServer((socket) => socket.destroy());
    await new Promise<void>((resolve, reject) => blocker.once("error", reject).listen(requestedProxySettings().httpPort, "127.0.0.1", resolve));
    try {
      // Caddy 2.11 writes the reason to its log, earlier ones only outside it.
      for (const supervised of [true, false]) {
        await expect(controller(supervised).upsert(routes())).rejects.toMatchObject({ code: "DEVFN_PROXY_RELOAD_FAILED",
          message: expect.stringMatching(NEWER ? /address already in use/ : new RegExp(`Caddy gave no message that Devroll may show\\. Look whether the ports it uses \\(${requestedProxySettings().httpPort}\\) are free, then start again\\.$`)) });
      }
    } finally { await new Promise<void>((resolve) => blocker.close(() => resolve())); }
  }, 60_000);

  it.skipIf(process.platform === "win32")("starts Caddy on its socket file while the TCP admin port is taken", async () => {
    answer = `${OK}Content-Length: 2\r\n\r\nok`;
    const blocker = net.createServer((socket) => socket.destroy());
    await new Promise<void>((resolve, reject) => blocker.once("error", reject).listen(requestedProxySettings().adminPort, "127.0.0.1", resolve));
    try {
      await controller(false).upsert(routes());
      expect((await owner()).ports?.adminSocket).toBeDefined();
      expect(await get("plain.localhost", "/")).toBe(200);
    } finally { await new Promise<void>((resolve) => blocker.close(() => resolve())); }
  }, 60_000);

  it.skipIf(process.platform === "win32")("writes an admin error without the address and the origin query", async () => {
    await controller(false).upsert(routes());
    const socketPath = (await owner()).ports!.adminSocket!;
    await new Promise<void>((resolve, reject) => http.get({ socketPath, path: "/config/", agent: false, headers: { origin: "https://other.example/callback?code=test-query-value" } },
      (response) => { response.on("end", () => resolve()).resume(); }).on("error", reject));
    // Caddy before 2.11 does not check the origin of a request on its socket file.
    if (NEWER) await waitFor(async () => (await file("proxy.log")).includes("client is not allowed to access from origin 'https://other.example/callback'"));
    expect(await everything()).not.toContain("test-query-value");
    expect(await file("proxy.log")).not.toContain("\"/config/\"");
  }, 30_000);

  it("says that Caddy gave no message after a signal", async () => {
    answer = `${OK}Content-Length: 2\r\n\r\nok`;
    await controller(true).upsert(routes());
    supervise(50);
    await waitFor(async () => (await readSupervisorRecord(stateDir))?.state === "watching");
    const first = await owner();
    await signalFixtureProcess(first, "SIGKILL", true);
    await waitFor(async () => (await readSupervisorRecord(stateDir))?.events.at(-1)?.restartedPid !== undefined, 20_000);
    const event = (await readSupervisorRecord(stateDir))!.events.at(-1)!;
    expect(event.pid).toBe(first.pid);
    expect(event.lastLog!.at(-1)).toMatch(/^Caddy gave no message that Devroll may show\. Look whether the ports it uses are free, then start again\.$/);
    expect(await get("plain.localhost", "/")).toBe(200);
  }, 60_000);
});
