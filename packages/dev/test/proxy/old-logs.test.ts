import { execFileSync, spawn } from "node:child_process";
import { closeSync } from "node:fs";
import { lstat, mkdir, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { matchesProcessIdentity } from "../../src/processes/index.js";
import { ensureProxySupervisor } from "../../src/proxy/index.js";
import { openCaddyLog } from "../../src/proxy/supervision.js";
import { fixtureProcess } from "../../test-support/child-processes.mjs";
import { stopChild, supervisionFixture } from "./supervision-fixture.js";

const { cleanups, stateDirectory } = supervisionFixture();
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
    for (const name of ["caddy.log.2", "notes.txt", "proxy.log"]) expect(await readFile(path.join(stateDir, name), "utf8")).toBe(`${name}\n`);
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
});
