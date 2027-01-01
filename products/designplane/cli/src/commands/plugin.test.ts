import { cp, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { controlCharacter, designplaneEndpoints, projectsEndpoints } from "@designplane/core";
import { addPlugin, checkPluginFolder, pluginsOfProject, pluginsRegistryFile, projectsRegistryFile, readPlugins, removePlugin, switchPluginOff } from "@designplane/core/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "../program.js";
import { cleanUp, temporaryDirectory, temporaryProject } from "../test-support.js";
import { terminalQuestion, type AskPerson } from "./plugin.js";

const source = resolve(dirname(fileURLToPath(import.meta.url)), "../../../e2e/test/support/pebble");
const cliSource = resolve(dirname(fileURLToPath(import.meta.url)), "..");

let home: string;
let plugin: string;
let project: string;

beforeEach(async () => {
  // Each test has a home list of its own, in a folder that is not there yet.
  home = join(await temporaryDirectory("home"), "devroll");
  vi.stubEnv("DESIGNPLANE_PROJECTS_FILE", join(home, "designplane-projects.json"));
  plugin = join(await temporaryDirectory("plugin"), "pebble");
  await cp(source, plugin, { recursive: true });
  project = await temporaryProject({ "package.json": "{}" });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await cleanUp();
});

const yes: AskPerson = () => Promise.resolve("yes");
async function run(argv: string[], ask: AskPerson | null = yes, cwd = project) {
  let stdout = "";
  let stderr = "";
  const code = await main(argv, { stdout: (text) => { stdout += text; }, stderr: (text) => { stderr += text; }, cwd, ask });
  return { code, stdout, stderr, all: stdout + stderr };
}
/** The first control character in an output, besides its line ends and the red the runner puts around an error. */
const foreign = (text: string) => controlCharacter(text.replaceAll("\n", "").replaceAll("\u001b[31m[x] ", "").replaceAll("\u001b[0m", ""));
const add = (ask?: AskPerson | null, cwd?: string) => run(["plugin", "add", plugin], ask, cwd);
const homeFiles = () => readdir(home, { recursive: true }).then((files) => files.sort(), () => null);
const on = async (root = project) => (await pluginsOfProject(root)).map(({ name }) => name);
async function change(edit: (json: { [key: string]: unknown; places: Record<string, unknown>[] }) => void): Promise<void> {
  const json = JSON.parse(await readFile(join(plugin, "plugin.json"), "utf8")) as { places: Record<string, unknown>[] };
  edit(json);
  await writeFile(join(plugin, "plugin.json"), JSON.stringify(json));
}

describe("designplane plugin add", () => {
  it("shows what the plugin is, asks, and copies only the files it names", async () => {
    await writeFile(join(plugin, "extra.js"), "a()");
    const asked: string[] = [];
    const result = await add((question) => { asked.push(question); return Promise.resolve("yes"); });
    expect(result.code).toBe(0);
    expect(asked).toEqual(["Add this plugin? Type yes to add it: "]);
    for (const part of ["Pebble 0.1.0 (pebble)", "Made up for tests. Pebble does not exist.", "Places: Pebble Post, Pebble Notes, Pebble Shelf", project]) expect(result.stderr).toContain(part);
    const [installed] = await readPlugins();
    expect((await readdir(installed!.folder)).sort()).toEqual(["notes.html", "plugin.json", "post.html", "shelf.html"]);
    expect(installed).toMatchObject({ name: "pebble", projects: [project], read: { status: "ok" } });
    expect((await stat(pluginsRegistryFile())).mode & 0o777).toBe(0o600);
    expect(dirname(pluginsRegistryFile())).toBe(dirname(projectsRegistryFile()));
  });

  it.each(["title", "TITLE"])("refuses repeated attributes during installation (%s)", async (second) => {
    await writeFile(join(plugin, "shelf.html"), `<html><p title="first" ${second}="second">Shelf</p></html>`);
    const ask = vi.fn(yes);
    expect(await add(ask)).toMatchObject({ code: 1, stderr: expect.stringMatching(/attribute.*title.*twice/i) });
    expect(ask).not.toHaveBeenCalled();
  });

  it("changes nothing without a terminal, also with yes piped in", async () => {
    expect(await add(null)).toMatchObject({ code: 1 });
    expect((await add(null)).stderr).toMatch(/A person has to answer.*Nothing was added/);
    // The command itself: its input is a pipe that says yes, whether or not the output is a terminal.
    const piped = new PassThrough();
    piped.end("yes\n");
    expect(terminalQuestion(piped, Object.assign(new PassThrough(), { isTTY: true }))).toBeNull();
    expect(terminalQuestion(Object.assign(new PassThrough(), { isTTY: true }), new PassThrough())).toBeNull();
    expect(await homeFiles()).toBeNull();
  });

  it.each([["y", "y\r"], ["Enter", "\r"], ["YES", "YES\r"], ["Ctrl+C", "\u0003"], ["Ctrl+C after yes", "yes\u0003"], ["Ctrl+D", "\u0004"]])("changes nothing for %s", async (_, keys) => {
    const input = Object.assign(new PassThrough(), { isTTY: true });
    const output = Object.assign(new PassThrough(), { isTTY: true });
    const ask = terminalQuestion(input, output)!;
    const result = await add((question) => { const answer = ask(question); input.write(keys); return answer; });
    expect(result).toMatchObject({ code: 1, stdout: "Nothing was added.\n" });
    expect(await homeFiles()).toBeNull();
  });

  it("takes a yes that is typed", async () => {
    const input = Object.assign(new PassThrough(), { isTTY: true });
    const ask = terminalQuestion(input, Object.assign(new PassThrough(), { isTTY: true }))!;
    expect((await add((question) => { const answer = ask(question); input.write("yes\r"); return answer; })).code).toBe(0);
    expect(await on()).toEqual(["pebble"]);
  });

  it("has no switch that answers the question", async () => {
    const help = await run(["plugin", "add", "--help"]);
    expect(help.stdout.match(/^ +-.*$/gm)).toEqual([expect.stringMatching(/^ +-h, --help /)]);
    for (const flag of ["--yes", "-y", "--force", "--no-input"]) expect((await run(["plugin", "add", plugin, flag])).code, flag).toBe(2);
    expect((await run(["--json", "plugin", "add", plugin], null)).code).toBe(1);
    expect(await homeFiles()).toBeNull();
  });

  it("refuses control characters before it asks, and prints none", async () => {
    const edits: ((json: Record<string, unknown> & { places: Record<string, unknown>[] }, text: string) => void)[] = [
      (json, text) => { json.title = text; }, (json, text) => { json.name = text; }, (json, text) => { json.version = text; }, (json, text) => { json.note = text; }, (json, text) => { json.places[0]!.title = text; },
    ];
    const original = await readFile(join(plugin, "plugin.json"), "utf8");
    for (const character of ["\u001b[1A\u001b[2K", "\n", "\u202e"]) for (const edit of edits) {
      await writeFile(join(plugin, "plugin.json"), original);
      await change((json) => edit(json, `Peb${character}ble`));
      const ask = vi.fn(yes);
      const result = await add(ask);
      expect(result.code).toBe(1);
      expect(ask).not.toHaveBeenCalled();
      expect(foreign(result.all)).toBeNull();
      expect(result.all.trimEnd().split("\n")).toHaveLength(1);
    }
    expect(await homeFiles()).toBeNull();
  });

  it("prints none from the name of a folder or a file", async () => {
    const strange = join(dirname(plugin), "peb\u001b[2J\nble\u202e");
    await cp(plugin, strange, { recursive: true });
    const other = join(await temporaryDirectory("project"), "sh\u001bop");
    await mkdir(other);
    const added = await run(["plugin", "add", strange], yes, other);
    expect(added.code).toBe(0);
    expect(added.stderr).toContain("peb<U+001B>[2J<U+000A>ble<U+202E>");
    const missing = await run(["plugin", "add", `${strange}x`]);
    expect(missing.code).toBe(1);
    const unknown = await run(["plugin", "off", "a\u202eb"]);
    expect(unknown.code).toBe(2);
    for (const { all } of [added, missing, unknown]) expect(foreign(all)).toBeNull();
  });
});

describe("the files of a plugin", () => {
  const refused = async (field: string | RegExp) => {
    const ask = vi.fn(yes);
    const result = await add(ask);
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(field);
    expect(ask).not.toHaveBeenCalled();
    expect(await homeFiles()).toBeNull();
  };

  it("refuses a picture gap whose asset is not in shows", async () => {
    await writeFile(join(plugin, "shelf.html"), '<html>\n<img src="{{asset:card}}"></html>');
    await refused(/places\[2\]\.page: shelf\.html.*card.*shows/);
  });

  it.each(["data-asset", "DATA-ASSET"])("reserves %s for the renderer", async (attribute) => {
    await writeFile(join(plugin, "shelf.html"), `<html>\n<img ${attribute}="card" src="{{asset:badge}}"></html>`);
    await refused(/shelf\.html, line 2: .*data-asset/i);
  });

  it("may not lead out of its folder, by path or by link", async () => {
    await writeFile(join(dirname(plugin), "secret.html"), "<html></html>");
    for (const page of ["../secret.html", join(dirname(plugin), "secret.html")]) {
      await change((json) => { json.places[1]!.page = page; });
      await refused(/plugin\.json: places\[1\]\.page: Expected an \.html file inside/);
    }
    await change((json) => { json.places[1]!.page = "link.html"; });
    await symlink(join(dirname(plugin), "secret.html"), join(plugin, "link.html"));
    await refused(/places\[1\]\.page: "link\.html" is a link out of the plugin's folder/);
    await rm(join(plugin, "plugin.json"));
    await writeFile(join(dirname(plugin), "other.json"), "{}");
    await symlink(join(dirname(plugin), "other.json"), join(plugin, "plugin.json"));
    await refused(/plugin\.json: "plugin\.json" is a link out/);
  });

  it("may not be too many, too large, twice, missing or something else than a file", async () => {
    const original = await readFile(join(plugin, "plugin.json"), "utf8");
    const reset = () => writeFile(join(plugin, "plugin.json"), original);
    const many = (count: number) => change((json) => { json.places = Array.from({ length: count }, (_, index) => ({ ...json.places[2], id: `p${index}`, page: `p${index}.html`, viewer: {} })); });
    await many(64);
    await refused(/plugin\.json: places: a plugin has at most 64 files, this one names 65/);
    await reset();

    // Six pages under the limit of one file, together over the limit of all.
    await many(6);
    for (let index = 0; index < 6; index += 1) await writeFile(join(plugin, `p${index}.html`), `<html>${" ".repeat(900 * 1024)}</html>`);
    await refused(/places\[5\]\.page: the files of the plugin are larger than 5 MB together/);
    await reset();

    await writeFile(join(plugin, "notes.html"), `<html>${" ".repeat(1024 * 1024)}</html>`);
    await refused(/places\[1\]\.page: "notes\.html" is larger than 1 MB/);
    await rm(join(plugin, "notes.html"));
    await refused(/places\[1\]\.page: there is no file "notes\.html"/);
    await mkdir(join(plugin, "notes.html"));
    await refused(/places\[1\]\.page: "notes\.html" is not a file/);
    await change((json) => { json.places[1]!.page = "post.html"; });
    await refused(/places\[1\]\.page: Expected a name of its own/);
    await rm(join(plugin, "plugin.json"));
    await refused(/there is no file "plugin\.json"/);
  });

  it("may not hold a script, nor load anything", async () => {
    for (const [body, why] of [["<script>a()</script>", /<script> may not stand/], ['<img src="https://name.example/a.png">', /loads something/]] as const) {
      await writeFile(join(plugin, "shelf.html"), `<html>\n${body}</html>`);
      await refused(why);
      await refused(/plugin\.json: places\[2\]\.page: shelf\.html, line 2: /);
    }
  });
});

describe("where a plugin is on", () => {
  it.each(["invalid JSON", "invalid entry", "too large", "missing target"])("preserves an unreadable plugin list (%s)", async (kind) => {
    const checked = await checkPluginFolder(plugin);
    const file = pluginsRegistryFile();
    await mkdir(dirname(file), { recursive: true });
    const source = kind === "invalid entry" ? '{"schemaVersion":1,"plugins":[{}]}' : "{".repeat(kind === "too large" ? 1024 ** 2 + 1 : 1);
    if (kind === "missing target") await symlink(join(home, "missing.json"), file);
    else await writeFile(file, source);
    for (const change of [() => switchPluginOff("pebble", project), () => removePlugin("pebble"), () => addPlugin(checked, project)]) {
      await expect(change()).rejects.toThrow();
    }
    if (kind === "missing target") await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
    else expect(await readFile(file, "utf8")).toBe(source);
  });

  it("refuses to write a plugin list that would exceed the reader's size limit", async () => {
    const file = pluginsRegistryFile();
    const checked = await checkPluginFolder(plugin);
    await mkdir(dirname(file), { recursive: true });
    const registry = { schemaVersion: 1, plugins: [{ name: "pebble", copy: "pebble.000000000001", projects: [""] }] };
    const json = () => `${JSON.stringify(registry, null, 2)}\n`;
    registry.plugins[0]!.projects[0] = "x".repeat(1024 ** 2 - Buffer.byteLength(json()));
    const before = json();
    await writeFile(file, before);
    await expect(addPlugin(checked, project)).rejects.toThrow(/larger than 1 MB/);
    expect(await readFile(file, "utf8")).toBe(before);
    expect(await homeFiles()).toEqual(["designplane-plugins", "designplane-plugins.json"]);
  });

  it("is on for the project it was added in, and for no other", async () => {
    const second = await temporaryProject();
    await add();
    expect(await on()).toEqual(["pebble"]);
    expect(await on(second)).toEqual([]);
    expect((await run(["plugin", "list"], null)).stdout).toBe("pebble  on  Pebble 0.1.0: Pebble Post, Pebble Notes, Pebble Shelf\n");
    expect((await run(["plugin", "list"], null, second)).stdout).toContain("pebble  off for this project");
    const again = await add(yes, second);
    expect(again.stderr).toContain("It replaces the copy that is already there, also for 1 other project it is on for.");
    expect(await on(second)).toEqual(["pebble"]);
    expect(await on()).toEqual(["pebble"]);
  });

  it("is off or removed when a person says so", async () => {
    const second = await temporaryProject();
    await add();
    await add(yes, second);
    expect((await run(["plugin", "off", "pebble"], null)).code).toBe(0);
    expect([await on(), await on(second)]).toEqual([[], ["pebble"]]);
    expect((await run(["plugin", "off", "pebble"], null)).code).toBe(2);
    expect((await run(["plugin", "remove", "pebble"], null)).code).toBe(0);
    expect(await on(second)).toEqual([]);
    expect(await homeFiles()).toEqual(["designplane-plugins", "designplane-plugins.json"]);
    expect((await run(["plugin", "remove", "pebble"], null)).code).toBe(2);
    expect((await run(["plugin", "list"], null)).stdout).toMatch(/^No plugins yet/);
  });

  it("keeps the other places on when one was taken out and it is added again", async () => {
    await add();
    await change((json) => { json.places.splice(1, 1); });
    // Until then the copy counts, not the folder.
    const places = async () => (await pluginsOfProject(project)).flatMap(({ read }) => (read.status === "ok" ? read.plugin.places.map(({ id }) => id) : []));
    expect(await places()).toEqual(["post", "notes", "shelf"]);
    await add();
    expect(await places()).toEqual(["post", "shelf"]);
    expect((await readdir(join(home, "designplane-plugins"))).length).toBe(1);
  });

  it("does not lose a plugin that is added at the same moment", async () => {
    const second = join(dirname(plugin), "second");
    await cp(plugin, second, { recursive: true });
    await writeFile(join(second, "plugin.json"), (await readFile(join(plugin, "plugin.json"), "utf8")).replace('"name": "pebble"', '"name": "gravel"'));
    await Promise.all([add(), run(["plugin", "add", second])]);
    expect(await on()).toEqual(["gravel", "pebble"]);
  });

  it("is never switched on by a file of the project", async () => {
    const list = JSON.stringify({ schemaVersion: 1, plugins: [{ name: "pebble", copy: "pebble.0123456789ab", projects: [project] }] });
    for (const path of ["designplane-plugins.json", ".designplane/designplane-plugins.json", "src/design/designplane-plugins.json"]) {
      await mkdir(dirname(join(project, path)), { recursive: true });
      await writeFile(join(project, path), list);
    }
    await writeFile(join(project, "designplane.config.json"), JSON.stringify({ plugins: ["pebble"] }));
    await writeFile(join(project, "src/design/assets.json"), JSON.stringify({ plugins: ["pebble"], brands: [] }));
    await cp(plugin, join(project, "pebble"), { recursive: true });
    expect(await on()).toEqual([]);
    expect((await run(["plugin", "list"], null)).stdout).toMatch(/^No plugins yet/);
  });

  it("says what is wrong with a copy that is damaged", async () => {
    await add();
    const [installed] = await readPlugins();
    await writeFile(join(installed!.folder, "plugin.json"), JSON.stringify({ interface: 2 }));
    expect((await run(["plugin", "list"], null)).stdout).toMatch(/pebble {2}on {2}.*interface 2.*interface 1/);
    await rm(installed!.folder, { recursive: true });
    expect((await run(["plugin", "list"], null)).stdout).toContain("Its copy is not there any more. Add it again.");
  });
});

it("an agent's tools and the daemon have no way to add or switch on a plugin", async () => {
  const tools = (await run(["tool", "--help"])).stdout;
  expect(tools).toContain("list-frames");
  expect(tools).not.toMatch(/plugin/i);
  expect(JSON.stringify([designplaneEndpoints, projectsEndpoints])).not.toMatch(/plugin/i);
  // Only the command imports what changes the list.
  const files = (await readdir(cliSource, { recursive: true })).filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"));
  const using: string[] = [];
  for (const file of files) if (/\b(addPlugin|switchPluginOff|removePlugin|changeRegistry|runPluginAdd)\b/.test(await readFile(join(cliSource, file), "utf8"))) using.push(file);
  expect(using.sort()).toEqual(["commands/plugin.ts", "program.ts"]);
});
