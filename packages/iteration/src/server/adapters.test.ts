import { chmod, mkdir, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { daemonAdapters, describeLoadedAdapters, loadAgentAdapters, type LoadedAdapters } from "./adapters.js";
import { cleanUp, fakeAgent, LINE_AGENT_DESCRIPTION, temporaryDirectory } from "./test-support.js";

afterEach(cleanUp);

let config: string;
let file: string;
let modules: string;
const builtIn = { "claude-code": fakeAgent("claude-code").adapter, codex: fakeAgent("codex").adapter };

/** The source of a module whose default export is `value`, an expression that may use `adapter(kind)`. */
const moduleSource = (value: string) => `
const adapter = (kind, more = {}) => ({
  kind, versionFloor: "1.2.0", description: ${JSON.stringify(LINE_AGENT_DESCRIPTION)},
  capabilities: { approvals: false, streamingText: false, sessionMcpServers: true, presetChangeable: false },
  start() { throw new Error("not started here"); }, probe: async () => ({ installed: false }), ...more,
});
export default ${value};
`;

async function writeModule(name: string, value: string): Promise<string> {
  const path = join(modules, name);
  await writeFile(path, moduleSource(value));
  return path;
}

async function load(adapters: unknown, lines: string[] = []): Promise<LoadedAdapters> {
  await writeFile(file, JSON.stringify({ adapters }));
  return loadAgentAdapters({ builtIn, file, log: (line) => lines.push(line) });
}

const outcome = (loaded: LoadedAdapters) => loaded.results.map(({ status, kind, reason }) => [status, kind, reason]);

beforeEach(async () => {
  config = await temporaryDirectory("config");
  modules = await temporaryDirectory("adapters");
  file = join(config, "adapters.json");
});

describe("loading adapters from the user's adapters file", () => {
  it("keeps the built-in adapters when there is no file", async () => {
    const loaded = await loadAgentAdapters({ builtIn, file });
    expect(loaded).toMatchObject({ file, problem: null, results: [] });
    expect(Object.keys(loaded.adapters)).toEqual(["claude-code", "codex"]);
    expect(describeLoadedAdapters(loaded, ["claude-code", "codex"])).toEqual(["Built in: claude-code, codex", `Adapters file: ${file}`, "No other adapters are configured."]);
  });

  it("loads an adapter and an adapter factory by absolute path, after the built-in ones, and says so", async () => {
    const lines: string[] = [];
    const first = await writeModule("first.mjs", "adapter(\"line-agent\")");
    const second = await writeModule("second.mjs", "async () => adapter(\"other-agent\")");
    const loaded = await load([first, { module: second }], lines);
    expect(outcome(loaded)).toEqual([["loaded", "line-agent", null], ["loaded", "other-agent", null]]);
    expect(Object.keys(loaded.adapters)).toEqual(["claude-code", "codex", "line-agent", "other-agent"]);
    expect(loaded.adapters["claude-code"]).toBe(builtIn["claude-code"]);
    expect(lines).toEqual([`Agent adapters: loaded line-agent from ${first}.`, `Agent adapters: loaded other-agent from ${second}.`]);
    expect(describeLoadedAdapters(loaded, ["claude-code", "codex"]).slice(2)).toEqual([`loaded   line-agent  (${first})`, `loaded   other-agent  (${second})`]);
  });

  it("loads a package installed beside the file, also one that can only be imported", async () => {
    for (const [name, manifest] of [["plain-adapter", { main: "index.mjs" }], ["@scope/import-only", { type: "module", exports: { ".": { import: "./index.mjs" } } }]] as const) {
      const root = join(config, "node_modules", name);
      await mkdir(root, { recursive: true });
      await writeFile(join(root, "package.json"), JSON.stringify({ name, version: "1.0.0", ...manifest }));
      await writeFile(join(root, "index.mjs"), moduleSource(`adapter(${JSON.stringify(name === "plain-adapter" ? "plain-agent" : "scoped-agent")})`));
    }
    const loaded = await load(["plain-adapter", "@scope/import-only", "not-installed"]);
    expect(outcome(loaded).slice(0, 2)).toEqual([["loaded", "plain-agent", null], ["loaded", "scoped-agent", null]]);
    expect(loaded.results[2]).toMatchObject({ status: "skipped", reason: expect.stringContaining("the package is not installed in") });
  });

  it("keeps import-only entries inside their packages, including when the package itself is linked", async () => {
    const nested = join(config, "nested");
    await mkdir(nested);
    file = join(nested, "adapters.json");
    const nodeModules = join(config, "node_modules");
    const root = join(nodeModules, "outside-entry");
    const linkedRoot = join(modules, "linked-package");
    await mkdir(root, { recursive: true });
    await mkdir(linkedRoot);
    const manifest = JSON.stringify({ exports: { import: "./index.mjs" } });
    await writeFile(join(root, "package.json"), manifest);
    await writeFile(join(linkedRoot, "package.json"), manifest);
    await writeFile(join(linkedRoot, "index.mjs"), moduleSource('adapter("linked-agent")'));
    await symlink(await writeModule("outside.mjs", 'adapter("outside-agent")'), join(root, "index.mjs"));
    await symlink(linkedRoot, join(nodeModules, "linked-package"));

    const loaded = await load(["outside-entry", "linked-package"]);
    expect(outcome(loaded)).toEqual([
      ["skipped", null, "the package's entry file is outside the package"],
      ["loaded", "linked-agent", null],
    ]);
  });

  it.each([
    [0o777, "skipped"],
    [0o700, "loaded"],
  ])("checks the folder holding an installed package link (mode %i)", async (mode, status) => {
    const nodeModules = join(config, "node_modules");
    await mkdir(nodeModules);
    await chmod(nodeModules, mode);
    await writeFile(join(modules, "package.json"), JSON.stringify({ main: "index.mjs" }));
    await writeModule("index.mjs", 'adapter("linked-agent")');
    await symlink(modules, join(nodeModules, "linked-adapter"));

    const loaded = await load(["linked-adapter"]);
    expect(loaded.results[0]).toMatchObject({ status, reason: status === "loaded" ? null : expect.stringContaining(`is writable by other users (${nodeModules})`) });
  });

  it("refuses a package that Node finds by self-reference outside the lookup folders", async () => {
    const name = "test-self-referenced-adapter";
    await writeFile(join(config, "package.json"), JSON.stringify({ name, exports: "./index.mjs" }));
    await writeFile(join(config, "index.mjs"), moduleSource('adapter("self-referenced-agent")'));
    expect(createRequire(file).resolve(name)).toBe(join(config, "index.mjs"));
    expect((await load([name])).results[0]).toMatchObject({ status: "skipped" });
  });

  it("skips a bad entry with its reason and still loads the others", async () => {
    const lines: string[] = [];
    const good = await writeModule("good.mjs", "adapter(\"line-agent\")");
    const loaded = await load([
      await writeModule("taken.mjs", "adapter(\"codex\")"),
      await writeModule("throws.mjs", "(() => { throw new Error(\"broken on purpose\"); })()"),
      await writeModule("factory-throws.mjs", "() => { throw new Error(\"factory failed\"); }"),
      await writeModule("shape.mjs", "{ kind: \"shape-agent\" }"),
      await writeModule("kind.mjs", "adapter(\"Bad Kind\")"),
      await writeModule("undescribed.mjs", "adapter(\"quiet-agent\", { description: undefined })"),
      await writeModule("nothing.mjs", "undefined"),
      "./relative.mjs",
      join(modules, "missing.mjs"),
      { module: good, enabled: false },
      42,
      good,
      await writeModule("again.mjs", "adapter(\"line-agent\")"),
    ], lines);
    expect(outcome(loaded)).toEqual([
      ["skipped", "codex", "the kind codex is already taken"],
      ["skipped", null, "broken on purpose"],
      ["skipped", null, "factory failed"],
      ["skipped", null, "it has no start and probe functions"],
      ["skipped", null, "its kind is not a lower-case slug such as my-agent"],
      ["skipped", null, "it does not describe itself (build it with defineAgentAdapter from @devroll/harness)"],
      ["skipped", null, "its default export is not an adapter object"],
      ["skipped", null, "it must be an absolute file path or a package name"],
      ["skipped", null, expect.stringContaining("ENOENT")],
      ["skipped", null, "it is switched off (\"enabled\": false)"],
      ["skipped", null, "an entry is a module name, an absolute path, or { \"module\": … }"],
      ["loaded", "line-agent", null],
      ["skipped", "line-agent", "the kind line-agent is already taken"],
    ]);
    expect(Object.keys(loaded.adapters)).toEqual(["claude-code", "codex", "line-agent"]);
    expect(loaded.adapters.codex).toBe(builtIn.codex);
    expect(lines).toHaveLength(13);
    expect(lines[0]).toBe(`Agent adapters: skipped ${join(modules, "taken.mjs")}: the kind codex is already taken.`);
  });

  it("reads nothing from a file, or a module, that somebody else could have written", async () => {
    const good = await writeModule("good.mjs", "adapter(\"line-agent\")");
    await load([good]);
    await chmod(file, 0o664);
    const lines: string[] = [];
    const groupWritable = await loadAgentAdapters({ builtIn, file, log: (line) => lines.push(line) });
    expect(groupWritable).toMatchObject({ problem: expect.stringContaining("the file is writable by other users"), results: [] });
    expect(Object.keys(groupWritable.adapters)).toEqual(["claude-code", "codex"]);
    expect(lines).toEqual([`Agent adapters: ${file} was not read: ${groupWritable.problem}.`]);
    expect(describeLoadedAdapters(groupWritable, ["claude-code"])[2]).toBe(`Not read: ${groupWritable.problem}.`);

    await chmod(file, 0o600);
    await chmod(config, 0o777);
    expect((await loadAgentAdapters({ builtIn, file })).problem).toContain("its folder is writable by other users");
    await chmod(config, 0o700);

    await chmod(good, 0o666);
    expect(outcome(await loadAgentAdapters({ builtIn, file }))).toEqual([["skipped", null, expect.stringContaining("the module file is writable by other users")]]);
    await chmod(good, 0o644);
    await chmod(modules, 0o777);
    expect(outcome(await loadAgentAdapters({ builtIn, file }))).toEqual([["skipped", null, expect.stringContaining("the module's folder is writable by other users")]]);
    await chmod(modules, 0o700);
    expect(outcome(await loadAgentAdapters({ builtIn, file }))).toEqual([["loaded", "line-agent", null]]);
  });

  it("checks ancestors of the adapters list and allows a sticky ancestor", async () => {
    const parent = config;
    const folder = join(parent, "private");
    const list = join(folder, "adapters.json");
    await mkdir(folder, { mode: 0o700 });
    await writeFile(list, JSON.stringify({ adapters: [] }));
    await chmod(parent, 0o777);
    expect((await loadAgentAdapters({ builtIn, file: list })).problem).toContain("writable by other users");
    await chmod(parent, 0o1777);
    expect((await loadAgentAdapters({ builtIn, file: list })).problem).toBeNull();
  });

  it("checks ancestors of an adapter module and allows a sticky ancestor", async () => {
    const path = join(modules, "private", "adapter.mjs");
    await mkdir(dirname(path), { mode: 0o700 });
    await writeFile(path, moduleSource('adapter("line-agent")'));
    await chmod(modules, 0o777);
    expect(outcome(await load([path]))).toEqual([["skipped", null, expect.stringContaining("writable by other users")]]);
    await chmod(modules, 0o1777);
    expect(outcome(await load([path]))).toEqual([["loaded", "line-agent", null]]);
  });

  it("does not follow a link in place of the file, and reports a file it cannot understand", async () => {
    const real = join(modules, "elsewhere.json");
    await writeFile(real, JSON.stringify({ adapters: [] }));
    await symlink(real, file);
    expect((await loadAgentAdapters({ builtIn, file })).problem).toBe("it is not a regular file");

    const other = join(config, "other.json");
    await writeFile(other, "{ not json");
    expect((await loadAgentAdapters({ builtIn, file: other })).problem).toContain("it is not JSON");
    await writeFile(other, JSON.stringify({ homes: [] }));
    expect((await loadAgentAdapters({ builtIn, file: other })).problem).toBe("it needs an \"adapters\" list");
  });
});

describe("the adapters a daemon starts with", () => {
  it("are the product's own and the user's file; adapters given in their place read no file unless one is named", async () => {
    const path = await writeModule("good.mjs", "adapter(\"line-agent\")");
    await writeFile(file, JSON.stringify({ adapters: [path] }));
    const lines: string[] = [];
    const log = (line: string) => lines.push(line);
    expect(Object.keys(await daemonAdapters({ builtIn: async () => builtIn, file, log }))).toEqual(["claude-code", "codex", "line-agent"]);
    expect(Object.keys(await daemonAdapters({ given: { codex: builtIn.codex }, builtIn: async () => builtIn, log }))).toEqual(["codex"]);
    expect(Object.keys(await daemonAdapters({ given: { codex: builtIn.codex }, builtIn: async () => builtIn, file, log }))).toEqual(["codex", "line-agent"]);
    expect(Object.keys(await daemonAdapters({ builtIn: async () => builtIn, file: null, log }))).toEqual(["claude-code", "codex"]);
    expect(lines).toHaveLength(2);
  });
});
