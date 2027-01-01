import { execFileSync, spawn } from "node:child_process";
import { closeSync, constants, existsSync, openSync } from "node:fs";
import { lstat, mkdir, readFile, readdir, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { matchesProcessIdentity } from "../../src/processes/index.js";
import { CADDY_LOG_MAX_BYTES, ensureProxySupervisor, proxySupervisionStatus, readSupervisorRecord } from "../../src/proxy/index.js";
import { openCaddyLog } from "../../src/proxy/supervision.js";
import { fixtureProcess } from "../../test-support/child-processes.mjs";
import { route, stopChild, supervisionFixture, waitFor, writeRoutes } from "./supervision-fixture.js";

const { cleanups, stateDirectory, spawnFixture, startSupervisor, fakeController } = supervisionFixture();
const faults = vi.hoisted(() => ({ unlink: "", beforeUnlink: undefined as (() => Promise<void>) | undefined, otherAuthority: false }));
vi.mock("../../src/proxy/settings-access.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/proxy/settings-access.js")>();
  return { ...actual, usesOtherAuthority: async (...args: Parameters<typeof actual.usesOtherAuthority>) => faults.otherAuthority || await actual.usesOtherAuthority(...args) };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, unlink: async (file: string) => {
    await faults.beforeUnlink?.();
    if (file === faults.unlink) throw Object.assign(new Error("fixture file is held"), { code: "EACCES" });
    await actual.unlink(file);
  } };
});

const names = ["caddy.log", "caddy.log.1"];
const old = async (stateDir: string) => (await readdir(stateDir)).filter((name) => name.startsWith("caddy.log")).sort();
const start = async (stateDir: string, real = true) => closeSync(await openCaddyLog(stateDir, real));

/** A stand-in for the supervisor of an earlier release, with its record. */
async function olderSupervisor(stateDir: string, extra: object = {}) {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
  cleanups.push(async () => { await stopChild(child); });
  const { pid, birthSignature } = (await fixtureProcess(child))!;
  const at = new Date().toISOString();
  await writeFile(path.join(stateDir, "proxy-supervisor.json"), JSON.stringify({ pid, birthSignature, startedAt: at, updatedAt: at, state: "watching", protocol: 2, events: [], ...extra }));
  return { child, alive: async () => await matchesProcessIdentity(pid, birthSignature) };
}

/** A running stand-in for Caddy with its owner record; one of this release has the name of its log in it. */
async function recordedCaddy(stateDir: string, extra: object = {}) {
  const child = spawnFixture();
  const { pid, birthSignature } = (await fixtureProcess(child))!;
  await writeFile(path.join(stateDir, "proxy-owner.json"), JSON.stringify({ pid, birthSignature, startedAt: new Date().toISOString(), ...extra }));
  return child;
}
const REASON = '{"level":"error","msg":"made-up last reason"}';

describe("local proxy: the log files of earlier releases", () => {
  let warnings: unknown[] = [];
  const stderr = () => {
    warnings = [];
    vi.spyOn(process.stderr, "write").mockImplementation((message, callback) => { warnings.push(message); if (typeof callback === "function") callback(); return true; });
  };
  afterEach(() => { vi.restoreAllMocks(); faults.unlink = ""; faults.beforeUnlink = undefined; faults.otherAuthority = false; });

  it.each([[names], [["caddy.log"]], [["caddy.log.1"]], [[]]])("deletes them at a start and nothing else (%j)", async (present) => {
    const stateDir = await stateDirectory();
    for (const name of [...present, "caddy.log.2", "notes.txt", "proxy.log"]) await writeFile(path.join(stateDir, name), `${name}\n`);
    stderr();
    await start(stateDir);
    expect(await old(stateDir)).toEqual(["caddy.log.2"]);
    expect((await readFile(path.join(stateDir, "proxy.log"), "utf8")).startsWith("proxy.log\n")).toBe(true);
    for (const name of ["caddy.log.2", "notes.txt"]) expect(await readFile(path.join(stateDir, name), "utf8")).toBe(`${name}\n`);
    expect(warnings).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("deletes a link and keeps its target", async () => {
    const stateDir = await stateDirectory();
    await writeFile(path.join(stateDir, "target.txt"), "fixture\n");
    await symlink("target.txt", path.join(stateDir, "caddy.log"));
    await symlink("missing.txt", path.join(stateDir, "caddy.log.1"));
    await start(stateDir);
    expect(await old(stateDir)).toEqual([]);
    expect(await readFile(path.join(stateDir, "target.txt"), "utf8")).toBe("fixture\n");
  });

  it.skipIf(process.platform === "win32")("leaves a directory and a named pipe, without waiting for them", async () => {
    const stateDir = await stateDirectory();
    await mkdir(path.join(stateDir, "caddy.log"));
    execFileSync("mkfifo", [path.join(stateDir, "caddy.log.1")]);
    stderr();
    await start(stateDir);
    expect((await lstat(path.join(stateDir, "caddy.log"))).isDirectory()).toBe(true);
    expect((await lstat(path.join(stateDir, "caddy.log.1"))).isFIFO()).toBe(true);
    expect(warnings).toEqual([]);
  }, 5_000);

  it("names a file that it cannot delete and deletes it at the next start", async () => {
    const stateDir = await stateDirectory();
    for (const name of names) await writeFile(path.join(stateDir, name), "fixture\n");
    faults.unlink = path.join(stateDir, "caddy.log");
    stderr();
    await start(stateDir);
    expect(await old(stateDir)).toEqual(["caddy.log"]);
    expect(warnings).toEqual([`warning: The old proxy log ${JSON.stringify(faults.unlink)} could not be deleted. The next start of the proxy tries again.\n`]);
    faults.unlink = "";
    await start(stateDir);
    expect(await old(stateDir)).toEqual([]);
    expect(warnings).toHaveLength(1);
  });

  it("deletes the log of an earlier release that ran in between", async () => {
    const stateDir = await stateDirectory();
    await start(stateDir);
    await writeFile(path.join(stateDir, "caddy.log"), "fixture\n");
    await start(stateDir);
    expect(await old(stateDir)).toEqual([]);
  });

  it("deletes nothing when Caddy is not started", async () => {
    const stateDir = await stateDirectory();
    for (const name of names) await writeFile(path.join(stateDir, name), "fixture\n");
    await start(stateDir, false);
    expect(await old(stateDir)).toEqual(names);
  });

  it.skipIf(process.platform === "win32").each(["watching", "stopped"])("deletes them only after an earlier release's supervisor ended (%s)", async (state) => {
    const stateDir = await stateDirectory();
    const supervisor = await olderSupervisor(stateDir, { state });
    await writeFile(path.join(stateDir, "caddy.log"), "fixture\n");
    const alive: boolean[] = [];
    faults.beforeUnlink = async () => { alive.push(await supervisor.alive()); };
    await start(stateDir);
    expect(alive).toEqual([false]);
    expect(await old(stateDir)).toEqual([]);
  }, 15_000);

  it.skipIf(process.platform === "win32")("does not stop a supervisor of this release", async () => {
    const stateDir = await stateDirectory();
    const supervisor = await olderSupervisor(stateDir, { omitsHeaders: true });
    await writeFile(path.join(stateDir, "caddy.log"), "fixture\n");
    await start(stateDir);
    expect(await supervisor.alive()).toBe(true);
    expect(await old(stateDir)).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("keeps them while it cannot tell whether an earlier supervisor ended", async () => {
    const stateDir = await stateDirectory();
    const supervisor = await olderSupervisor(stateDir, { birthSignature: undefined });
    for (const name of names) await writeFile(path.join(stateDir, name), "fixture\n");
    stderr();
    await start(stateDir);
    expect(await supervisor.alive()).toBe(true);
    expect(await old(stateDir)).toEqual(names);
    expect(warnings).toHaveLength(2);
  });

  it.skipIf(process.platform === "win32")("deletes nothing while an earlier supervisor is kept", async () => {
    const stateDir = await stateDirectory();
    const supervisor = await olderSupervisor(stateDir);
    for (const name of names) await writeFile(path.join(stateDir, name), "fixture\n");
    // Ports and data directory as an earlier release recorded them, for another certificate authority.
    const record = JSON.parse(await readFile(path.join(stateDir, "proxy-supervisor.json"), "utf8")) as { pid: number; birthSignature: string; startedAt: string };
    await writeFile(path.join(stateDir, "proxy-owner.json"), JSON.stringify({ pid: record.pid, birthSignature: record.birthSignature, startedAt: record.startedAt }));
    faults.otherAuthority = true;
    expect(await ensureProxySupervisor(stateDir, { command: process.execPath, args: ["-e", ""] })).toBe(record.pid);
    expect(await supervisor.alive()).toBe(true);
    expect(await old(stateDir)).toEqual(names);
  });

  it("empties the log that a Caddy of an earlier release still writes, and keeps no copy", async () => {
    const stateDir = await stateDirectory();
    const file = path.join(stateDir, "caddy.log");
    await writeRoutes(stateDir, [route]);
    await writeFile(file, Buffer.alloc(CADDY_LOG_MAX_BYTES + 1, 0x61));
    // The earlier release opens the log with these flags and gives it to Caddy as its output.
    const output = openSync(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT, 0o600);
    const writer = spawn(process.execPath, ["-e", "let n = 0; setInterval(() => process.stdout.write(`line ${n += 1}\\n`), 10)"], { stdio: ["ignore", output, "ignore"] });
    closeSync(output);
    cleanups.push(async () => { await stopChild(writer); });
    const { pid, birthSignature } = (await fixtureProcess(writer))!;
    await writeFile(path.join(stateDir, "proxy-owner.json"), JSON.stringify({ pid, birthSignature, startedAt: new Date().toISOString() }));
    const { abort, running } = startSupervisor(stateDir, { pollMs: 20, createController: fakeController(stateDir) });
    await waitFor(async () => (await stat(file)).size < CADDY_LOG_MAX_BYTES);
    const emptied = (await stat(file)).size;
    await waitFor(async () => (await stat(file)).size > emptied + 50);
    abort.abort();
    await running;
    await stopChild(writer);
    // Every later line stands from the start of the file on, without a hole before it.
    expect(await readFile(file, "utf8")).toMatch(/^(?:line \d+\n)+$/);
    expect(await old(stateDir)).toEqual(["caddy.log"]);
  }, 15_000);

  it("empties and reads the log of a Caddy that an earlier release started, until the next start", async () => {
    const stateDir = await stateDirectory();
    const file = path.join(stateDir, "caddy.log"), next = path.join(stateDir, "proxy.log");
    await writeRoutes(stateDir, [route]);
    const caddy = await recordedCaddy(stateDir);
    await writeFile(file, Buffer.alloc(CADDY_LOG_MAX_BYTES + 1, 0x61));
    const supervised = fakeController(stateDir);
    const { abort, running } = startSupervisor(stateDir, { pollMs: 20, backoffBaseMs: 10, createController: (onSpawned) => {
      const controller = supervised(onSpawned);
      // The start of this release opens the log and then records its Caddy with the name of that log.
      return { ...controller, restartIfStopped: async (options) => {
        await start(stateDir);
        const result = await controller.restartIfStopped(options);
        const owner = path.join(stateDir, "proxy-owner.json");
        await writeFile(owner, JSON.stringify({ ...JSON.parse(await readFile(owner, "utf8")) as object, log: "proxy.log" }));
        return result;
      } };
    } });
    await waitFor(async () => (await stat(file)).size === 0);
    expect(await old(stateDir)).toEqual(["caddy.log"]);
    expect((await proxySupervisionStatus(stateDir)).logPath).toBe(file);
    // The supervisor's own lines are already in the file that stays.
    expect(await readFile(next, "utf8")).toContain("supervising Caddy");
    await writeFile(file, `${REASON}\n`);
    await stopChild(caddy);
    await waitFor(async () => (await readSupervisorRecord(stateDir))?.events.at(-1)?.restartedPid !== undefined);
    await waitFor(async () => (await proxySupervisionStatus(stateDir)).logPath === next);
    abort.abort();
    await running;
    expect((await readSupervisorRecord(stateDir))!.events.at(-1)!.lastLog!.at(-1)).toBe(REASON);
    expect(await old(stateDir)).toEqual([]);
  }, 15_000);

  it("keeps the last reason of an old log that it deletes before a supervisor read it, without its headers", async () => {
    const stateDir = await stateDirectory();
    await writeFile(path.join(stateDir, "caddy.log"), `${JSON.stringify({ level: "error", msg: "made-up last reason", request: { headers: { "X-Made-Up": ["test-header-value"] } } })}\n`);
    await start(stateDir);
    expect(existsSync(path.join(stateDir, "caddy.log"))).toBe(false);
    const kept = await readFile(path.join(stateDir, "proxy.log"), "utf8");
    expect(kept).toContain("made-up last reason");
    expect(kept).not.toContain("test-header-value");
  });

  it("names the log of this release for a Caddy of this release, also beside an old file", async () => {
    const stateDir = await stateDirectory();
    await writeFile(path.join(stateDir, "caddy.log"), "fixture\n");
    await recordedCaddy(stateDir, { log: "proxy.log" });
    expect((await proxySupervisionStatus(stateDir)).logPath).toBe(path.join(stateDir, "proxy.log"));
  });
});
