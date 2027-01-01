import { spawnSync } from "node:child_process";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { lockClaimPath } from "@devroll/local-daemon/file-lock";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentHome } from "../protocol.js";
import { createAgentHomeRegistry, DEFAULT_AGENT_HOMES, defaultAgentHomes, isDefaultHomeId, type AgentHomeRegistry, type AgentHomeRegistryOptions } from "./homes.js";
import { cleanUp, countingIds, fakeAgent, lineAgent, temporaryDirectory, type FakeAgent } from "./test-support.js";

let homesFile: string;
let directory: string;
let claude: FakeAgent;
let codex: FakeAgent;

function registry(options: Partial<AgentHomeRegistryOptions> = {}): AgentHomeRegistry {
  return createAgentHomeRegistry({
    homesFile,
    adapters: { "claude-code": claude.adapter, codex: codex.adapter },
    probe: (adapter, home, signal) => adapter.probe({ home, signal }),
    idGenerator: countingIds("home"),
    ...options,
  });
}

beforeEach(async () => {
  homesFile = join(await temporaryDirectory("config"), "devroll", "agents.json");
  directory = await temporaryDirectory("agent-home");
  claude = fakeAgent("claude-code");
  codex = fakeAgent("codex");
});

afterEach(cleanUp);

describe("agent homes", () => {
  it("lists the two default homes before any is added", async () => {
    const homes = registry();
    expect(await homes.list()).toEqual(DEFAULT_AGENT_HOMES);
    expect(DEFAULT_AGENT_HOMES.map(({ id, directory: home }) => [id, home])).toEqual([["default-claude-code", null], ["default-codex", null]]);
    await expect(stat(homesFile)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("adds, renames, moves and removes a home in a private file", async () => {
    const homes = registry();
    const added = await homes.add({ agent: "codex", label: "Work", directory });
    expect(added).toEqual({ id: "home-000001", agent: "codex", label: "Work", directory });
    expect(await homes.find("home-000001")).toEqual(added);
    expect((await stat(homesFile)).mode & 0o777).toBe(0o600);
    expect((await stat(dirname(homesFile))).mode & 0o777).toBe(0o700);
    expect(JSON.parse(await readFile(homesFile, "utf8"))).toEqual({ schemaVersion: 1, homes: [added] });

    const other = await temporaryDirectory("other-home");
    expect(await homes.update("home-000001", { label: "Personal" })).toEqual({ ...added, label: "Personal" });
    expect(await homes.update("home-000001", { directory: other })).toEqual({ ...added, label: "Personal", directory: other });
    expect((await homes.list()).map(({ id }) => id)).toEqual(["default-claude-code", "default-codex", "home-000001"]);

    await homes.remove("home-000001");
    expect(await homes.find("home-000001")).toBeNull();
    expect(JSON.parse(await readFile(homesFile, "utf8"))).toEqual({ schemaVersion: 1, homes: [] });
  });

  it("shares the file with another registry", async () => {
    await registry().add({ agent: "claude-code", label: "One", directory });
    const second = registry({ idGenerator: countingIds("other") });
    await second.add({ agent: "codex", label: "Two", directory });
    expect((await registry().list()).map(({ label }) => label)).toEqual(["Claude Code default", "Codex default", "One", "Two"]);
  });

  it("refuses a directory that is relative, missing or a file", async () => {
    const homes = registry();
    const file = join(directory, "file.txt");
    await writeFile(file, "x");
    for (const bad of ["relative/home", join(directory, "missing"), file]) {
      await expect(homes.add({ agent: "codex", label: "Bad", directory: bad })).rejects.toMatchObject({ status: 400, code: "invalid_home" });
    }
    const added = await homes.add({ agent: "codex", label: "Good", directory });
    await expect(homes.update(added.id, { directory: join(directory, "missing") })).rejects.toMatchObject({ code: "invalid_home" });
    expect((await homes.find(added.id))?.directory).toBe(directory);
  });

  it("never changes or removes a default home, and answers home_not_found for an unknown one", async () => {
    const homes = registry();
    await expect(homes.remove("default-codex")).rejects.toMatchObject({ code: "invalid_request" });
    await expect(homes.update("default-claude-code", { label: "Mine" })).rejects.toMatchObject({ code: "invalid_request" });
    await expect(homes.remove("home-none")).rejects.toMatchObject({ status: 404, code: "home_not_found" });
    await expect(homes.update("home-none", { label: "x" })).rejects.toMatchObject({ code: "home_not_found" });
    expect(await homes.find("home-none")).toBeNull();
  });

  it("skips entries of the file that are not homes, and reads a damaged file as empty", async () => {
    await mkdir(dirname(homesFile), { recursive: true });
    const good: AgentHome = { id: "home-good", agent: "codex", label: "Good", directory };
    await writeFile(homesFile, JSON.stringify({ homes: [good, { id: "x" }, { ...good, id: "default-codex" }, good] }));
    expect((await registry().list()).map(({ id }) => id)).toEqual(["default-claude-code", "default-codex", "home-good"]);
    await writeFile(homesFile, "{ not json");
    expect(await registry().list()).toEqual(DEFAULT_AGENT_HOMES);
  });

  it("reports each home with what its CLI says, probing every home at once", async () => {
    codex.probe = { installed: true, version: "0.9.0", meetsVersionFloor: false, signedIn: false, account: null, error: null };
    const homes = registry({ isMcpRegistered: async (home) => home.directory !== null });
    const added = await homes.add({ agent: "codex", label: "Work", directory });
    expect(await homes.statuses()).toEqual([
      { ...DEFAULT_AGENT_HOMES[0], installed: true, version: "1.2.3", meetsVersionFloor: true, signedIn: true, account: "owner@example.invalid", mcpRegistered: true, error: null },
      { ...DEFAULT_AGENT_HOMES[1], installed: true, version: "0.9.0", meetsVersionFloor: false, signedIn: false, account: null, mcpRegistered: false, error: null },
      { ...added, installed: true, version: "0.9.0", meetsVersionFloor: false, signedIn: false, account: null, mcpRegistered: true, error: null },
    ]);
    expect(claude.probed).toEqual([null]);
    expect(codex.probed).toEqual([null, directory]);
  });

  it("answers from the last probe for thirty seconds, unless told to forget it", async () => {
    const homes = registry();
    const [home] = DEFAULT_AGENT_HOMES;
    await homes.statuses();
    await homes.statuses();
    expect(await homes.status(home!)).toMatchObject({ id: "default-claude-code", installed: true });
    expect(claude.probed).toHaveLength(1);

    homes.forget(home);
    await homes.statuses();
    expect(claude.probed).toHaveLength(2);
    expect(codex.probed).toHaveLength(1);

    homes.forget();
    await homes.statuses();
    expect(codex.probed).toHaveLength(2);

    const impatient = registry({ probeCacheMs: 0 });
    await impatient.statuses();
    await impatient.statuses();
    expect(claude.probed).toHaveLength(5);
  });

  it("gives every adapter the daemon runs a default home, and adds homes for them", async () => {
    const line = lineAgent();
    const adapters = { "claude-code": claude.adapter, codex: codex.adapter, "line-agent": line.adapter };
    const homes = registry({ adapters });
    const third = { id: "default-line-agent", agent: "line-agent", label: "Line Agent default", directory: null };
    expect(defaultAgentHomes(adapters)).toEqual([...DEFAULT_AGENT_HOMES, third]);
    expect(await homes.list()).toEqual([...DEFAULT_AGENT_HOMES, third]);
    expect([isDefaultHomeId("default-line-agent"), isDefaultHomeId("home-000001"), isDefaultHomeId(null)]).toEqual([true, false, false]);
    await expect(homes.remove("default-line-agent")).rejects.toMatchObject({ code: "invalid_request" });

    const added = await homes.add({ agent: "line-agent", label: "Work", directory });
    expect(await homes.status(added)).toMatchObject({ agent: "line-agent", installed: true, account: "owner@example.invalid", mcpRegistered: true });
    expect(line.probed).toEqual([directory]);
  });

  it("lists a stored home whose adapter is not loaded as unavailable, with the reason, and adds none for it", async () => {
    const withLine = registry({ adapters: { "claude-code": claude.adapter, codex: codex.adapter, "line-agent": lineAgent().adapter } });
    const added = await withLine.add({ agent: "line-agent", label: "Work", directory });

    const homes = registry();
    expect(await homes.list()).toEqual([...DEFAULT_AGENT_HOMES, added]);
    expect((await homes.statuses()).at(-1)).toEqual({
      ...added, installed: false, version: null, meetsVersionFloor: false, signedIn: null, account: null, mcpRegistered: null,
      error: "No adapter for line-agent is loaded in this daemon. Add it to the adapters file and restart the daemon, or choose another agent.", adapterLoaded: false,
    });
    await expect(homes.add({ agent: "line-agent", label: "More", directory })).rejects.toMatchObject({ code: "invalid_request", message: expect.stringContaining("No adapter for line-agent is loaded") });
    // It can still be renamed and removed.
    expect(await homes.update(added.id, { label: "Old" })).toMatchObject({ label: "Old" });
    await homes.remove(added.id);
    expect(await homes.list()).toEqual(DEFAULT_AGENT_HOMES);
  });

  it("reports a probe that fails or never answers as an agent that is not there", async () => {
    claude.probe = new Error("spawn claude ENOENT");
    const homes = registry({ probeTimeoutMs: 30, probe: (adapter, home, signal) => (adapter.kind === "codex" ? new Promise(() => undefined) : adapter.probe({ home, signal })) });
    const [first, second] = await homes.statuses();
    expect(first).toMatchObject({ installed: false, version: null, signedIn: null, mcpRegistered: null, error: "spawn claude ENOENT" });
    expect(second).toMatchObject({ installed: false, error: expect.stringMatching(/did not answer/) });
  });

  it("does not know whether MCP is registered when the product cannot tell", async () => {
    const [, home] = await registry().statuses();
    expect(home?.mcpRegistered).toBeNull();
    const failing = registry({ isMcpRegistered: () => Promise.reject(new Error("codex mcp list failed")) });
    expect((await failing.statuses())[1]).toMatchObject({ installed: true, mcpRegistered: null });
  });
});

describe("the homes file shared by several daemons", () => {
  /** One registry per daemon: each has its own queue, and only the file is shared. */
  const daemons = (count: number) => Array.from({ length: count }, (_unused, index) => registry({ idGenerator: countingIds(`daemon${index}`) }));
  const labels = async () => (await registry().list()).map(({ label }) => label).filter((label) => label.startsWith("Home")).sort();
  const lockFile = () => `${homesFile}.lock`;
  /** The pid of a process that has ended. */
  const endedPid = () => spawnSync(process.execPath, ["-e", ""]).pid;

  it("keeps every home when daemons add at the same moment, and leaves only the homes file", async () => {
    await Promise.all(daemons(6).map((homes, index) => homes.add({ agent: "codex", label: `Home ${index}`, directory })));
    expect(await labels()).toEqual(["Home 0", "Home 1", "Home 2", "Home 3", "Home 4", "Home 5"]);
    expect(await readdir(dirname(homesFile))).toEqual(["agents.json"]);
  });

  it("refuses to change a file it cannot read, and leaves it as it is", async () => {
    await mkdir(dirname(homesFile), { recursive: true });
    for (const damaged of ["{ not json", "[]", ""]) {
      await writeFile(homesFile, damaged);
      const homes = registry();
      await expect(homes.add({ agent: "codex", label: "Work", directory })).rejects.toMatchObject({ status: 500, message: expect.stringContaining(homesFile) });
      await expect(homes.remove("home-000001")).rejects.toMatchObject({ status: 500 });
      expect(await readFile(homesFile, "utf8")).toBe(damaged);
      // Reading still shows what can be shown.
      expect(await homes.list()).toEqual(DEFAULT_AGENT_HOMES);
    }
    expect(await readdir(dirname(homesFile))).toEqual(["agents.json"]);
  });

  it("refuses to change a file with an entry, a field or a version it does not know, and leaves it as it is", async () => {
    await mkdir(dirname(homesFile), { recursive: true });
    const good: AgentHome = { id: "home-good", agent: "codex", label: "Good", directory };
    for (const file of [
      { schemaVersion: 1, homes: [good, { ...good, id: "home-long", label: "x".repeat(61) }] },
      { schemaVersion: 1, homes: [{ ...good, colour: "blue" }] },
      { schemaVersion: 1, homes: [good], shared: true },
      { schemaVersion: 2, homes: [good] },
    ]) {
      const text = JSON.stringify(file);
      await writeFile(homesFile, text);
      await expect(registry().add({ agent: "codex", label: "Work", directory })).rejects.toMatchObject({ status: 500, message: expect.stringContaining("nothing was changed") });
      await expect(registry().remove("home-good")).rejects.toMatchObject({ status: 500 });
      expect(await readFile(homesFile, "utf8")).toBe(text);
      expect((await registry().list()).map(({ id }) => id)).toContain("home-good");
    }
  });

  it("takes over a lock whose process is gone, is not valid, or was left by an earlier process with this pid", async () => {
    await mkdir(dirname(homesFile), { recursive: true });
    const stale = [JSON.stringify({ pid: endedPid(), token: "gone" }), "not a lock", JSON.stringify({ pid: process.pid, token: "earlier-process" })];
    for (const [index, text] of stale.entries()) {
      await writeFile(lockFile(), text);
      await registry({ idGenerator: countingIds(`stale${index}`) }).add({ agent: "codex", label: `Home ${index}`, directory });
    }
    expect(await labels()).toEqual(["Home 0", "Home 1", "Home 2"]);
    expect(await readdir(dirname(homesFile))).toEqual(["agents.json"]);
  });

  it("lets one daemon at a time take over a stale lock", async () => {
    await mkdir(dirname(homesFile), { recursive: true });
    await writeFile(lockFile(), JSON.stringify({ pid: endedPid(), token: "gone" }));
    await Promise.all(daemons(6).map((homes, index) => homes.add({ agent: "codex", label: `Home ${index}`, directory })));
    expect(await labels()).toEqual(["Home 0", "Home 1", "Home 2", "Home 3", "Home 4", "Home 5"]);
    expect(await readdir(dirname(homesFile))).toEqual(["agents.json"]);
  });

  it("gets past the claim of a process that ended while it took a stale lock over", async () => {
    await mkdir(dirname(homesFile), { recursive: true });
    const stale = JSON.stringify({ pid: endedPid(), token: "gone" });
    await writeFile(lockFile(), stale);
    await writeFile(lockClaimPath(lockFile(), stale), JSON.stringify({ pid: endedPid(), token: "gone-too" }));
    await registry().add({ agent: "codex", label: "Home 0", directory });
    expect(await labels()).toEqual(["Home 0"]);
    expect(await readdir(dirname(homesFile))).toEqual(["agents.json"]);
  });

  it("waits for a running process's lock, then gives up without writing and says which file it is", async () => {
    await mkdir(dirname(homesFile), { recursive: true });
    // The process that started this one runs for as long as the test does.
    const held = JSON.stringify({ pid: process.ppid, token: "held" });
    await writeFile(lockFile(), held);
    await expect(registry({ lockWaitMs: 60 }).add({ agent: "codex", label: "Work", directory }))
      .rejects.toMatchObject({ status: 503, message: expect.stringContaining(lockFile()) });
    await expect(stat(homesFile)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(lockFile(), "utf8")).toBe(held);
    expect(await readdir(dirname(homesFile))).toEqual(["agents.json.lock"]);
  });

  it("goes on once the lock is released", async () => {
    await mkdir(dirname(homesFile), { recursive: true });
    await writeFile(lockFile(), JSON.stringify({ pid: process.ppid, token: "held" }));
    const adding = registry().add({ agent: "codex", label: "Home 0", directory });
    await new Promise((resolve) => setTimeout(resolve, 60));
    await rm(lockFile());
    await adding;
    expect(await labels()).toEqual(["Home 0"]);
  });
});
