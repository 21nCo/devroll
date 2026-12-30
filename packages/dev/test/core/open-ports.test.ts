import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import { runCli } from "../../src/cli/index.js";
import { validateDevFnConfig } from "../../src/config/index.js";
import * as openPorts from "../../src/core/open-ports.js";
import type { ListenerInfo } from "../../src/ports/index.js";

const { lifecyclePortWarnings, undeclaredPortWarnings } = openPorts;
const scan = (listeners: Array<Partial<ListenerInfo>>, inspection = { tcp: true, udp: true, docker: false }) => ({
  listeners: listeners.map((item): ListenerInfo => ({ protocol: "tcp", host: "*", port: 4100, pid: process.pid, source: "os", ...item })), inspection,
});
const web = { name: "web", pid: process.pid, declared: [{ port: 4100, protocol: "tcp" as const }] };

describe("undeclared port warnings", () => {
  it("names the process, the protocol, the port and where it can be reached", async () => {
    const warnings = await undeclaredPortWarnings([web], scan([{}, { port: 9229, host: "0.0.0.0" }, { port: 9229, host: "[::]" }, { port: 4100, protocol: "udp", host: "192.0.2.4" }]));
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain("Process web keeps TCP port 9229 open on all network interfaces");
    expect(warnings[1]).toContain("Process web keeps UDP port 4100 open on 192.0.2.4");
  });

  it("says nothing about declared ports, loopback, outgoing UDP sockets and other processes", async () => {
    expect(await undeclaredPortWarnings([web], scan([
      {}, { port: 9229, host: "127.0.0.1" }, { port: 9229, host: "[::1]" }, { port: 53_000, protocol: "udp", host: "192.0.2.4", connected: true }, { port: 9229, pid: 1 },
    ]))).toEqual([]);
  });

  it("says when listeners could not be read", async () => {
    expect(await undeclaredPortWarnings([web], scan([], { tcp: true, udp: false, docker: false }))).toEqual([expect.stringMatching(/^Undeclared UDP ports of web could not be checked/)]);
  });

  it("ends its reads at the limit and says what could not be checked", async () => {
    const config = validateDevFnConfig({ version: 1, project: { id: "open-port" }, processes: { web: { adapter: "command", command: ["true"] } }, profiles: { default: { processes: ["web"] } } });
    expect(await lifecyclePortWarnings(config, [{ name: "web", pid: process.pid }], [], undefined, 0)).toEqual(["TCP", "UDP"].map((protocol) => `Undeclared ${protocol} ports of web could not be checked: the listeners of this machine could not be read.`));
  });
});

it("warns in up, a repeated up and status about a port opened by a child process, and still starts", async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "devfn-open-port-"));
  const stateDir = path.join(cwd, "state");
  await writeFile(path.join(cwd, "child.mjs"), "import net from 'node:net'; const s = net.createServer(); s.listen(0, '0.0.0.0', () => process.send(s.address().port)); process.on('disconnect', () => process.exit());\n");
  await writeFile(path.join(cwd, "server.mjs"), `import { fork } from 'node:child_process'; import http from 'node:http'; import { writeFileSync } from 'node:fs';
let open = false;
http.createServer((_q, r) => { r.statusCode = open ? 200 : 503; r.end(); }).listen(Number(process.env.PORT), '127.0.0.1');
fork('child.mjs').on('message', (port) => { writeFileSync('open-port', String(port)); open = true; });
`);
  await writeFile(path.join(cwd, "devfn.config.json"), JSON.stringify({
    version: 1, project: { id: "open-port" }, ports: { app: { env: "PORT" } },
    processes: { app: { adapter: "command", command: [process.execPath, "server.mjs"], ports: ["app"], health: { type: "http", port: "app", timeoutMs: 10_000 } } },
    profiles: { default: { processes: ["app"] } },
  }));
  const invoke = async (...args: string[]) => {
    let stdout = ""; let stderr = "";
    const code = await runCli([...args, "--state-dir", stateDir], { cwd, stdout: (text) => { stdout += text; }, stderr: (text) => { stderr += text; } });
    return { code, stdout, stderr };
  };
  try {
    const first = await invoke("up", "--trust", "--json");
    const port = await readFile(path.join(cwd, "open-port"), "utf8");
    const warning = expect.stringContaining(`Process app keeps TCP port ${port} open on all network interfaces`);
    expect(JSON.parse(first.stdout)).toMatchObject({ ok: true, state: "ready", warnings: [warning] });
    expect(JSON.parse((await invoke("up", "--json")).stdout)).toMatchObject({ ok: true, alreadyRunning: true, warnings: [warning] });
    expect(JSON.parse((await invoke("status", "--json")).stdout)).toMatchObject({ ok: true, state: "ready", warnings: [warning] });
    expect((await invoke("status")).stdout).toContain(`warning: Process app keeps TCP port ${port} open`);
    const text = await invoke("up");
    expect(text.stdout + text.stderr).toContain(`Process app keeps TCP port ${port} open`);
  } finally {
    await invoke("down").catch(() => undefined);
    await rm(cwd, { recursive: true, force: true });
  }
}, 40_000);

it("ends the deadline of up once the start is ready and keeps its signal handlers during the port check", async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "devfn-open-port-"));
  const args = ["--state-dir", path.join(cwd, "state")];
  await writeFile(path.join(cwd, "devfn.config.json"), JSON.stringify({
    version: 1, project: { id: "open-port" }, processes: { app: { adapter: "command", command: [process.execPath, "-e", "setInterval(() => undefined, 1000)"] } }, profiles: { default: { processes: ["app"] } },
  }));
  const run = (...command: string[]) => runCli([...command, ...args], { cwd, stdout: () => undefined, stderr: () => undefined });
  const before = process.listenerCount("SIGINT");
  const [timers, cleared] = [vi.spyOn(globalThis, "setTimeout"), vi.spyOn(globalThis, "clearTimeout")];
  let seen: { cleared: boolean; handlers: number } | undefined;
  const check = vi.spyOn(openPorts, "lifecyclePortWarnings").mockImplementation(async () => {
    const deadline = timers.mock.results[timers.mock.calls.findIndex(([, delay]) => delay === 123_000)]!.value as NodeJS.Timeout;
    seen = { cleared: cleared.mock.calls.some(([timer]) => timer === deadline), handlers: process.listenerCount("SIGINT") - before };
    return [];
  });
  try {
    for (const start of ["new", "repeated"]) {
      seen = undefined;
      expect(await run("up", "--trust", "--timeout", "123")).toBe(0);
      expect(seen, start).toEqual({ cleared: true, handlers: 1 });
      timers.mockClear(); cleared.mockClear();
    }
  } finally {
    for (const spy of [check, timers, cleared]) spy.mockRestore();
    await run("down").catch(() => undefined);
    await rm(cwd, { recursive: true, force: true });
  }
}, 40_000);
