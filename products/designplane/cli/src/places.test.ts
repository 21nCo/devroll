import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { designplaneEndpoints } from "@designplane/core";
import { addPlugin, checkPluginFolder, pluginsOfProject, switchPluginOff } from "@designplane/core/node";
import { afterEach, describe, expect, it } from "vitest";
import { createPlaywrightProvider, INSTALL_BROWSER_HINT, type ScreenshotProvider } from "./daemon/screenshots.js";
import { cleanUp, startTestDaemon, temporaryDirectory, temporaryProject } from "./test-support.js";
import { createDesignplaneToolHost } from "./tools.js";

const product = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const support = join(product, "e2e/test/support");
const ASSETS = "src/design/assets.json";
interface Entry { id: string; name: string; color: string; assets: Record<string, unknown> }
afterEach(cleanUp);

type Result = Awaited<ReturnType<ReturnType<typeof createDesignplaneToolHost>["call"]>>;
const data = (result: Result) => result.structuredContent as Record<string, unknown>;

/** The tools of a project with the made-up plugin, and with its brands unless `brands` is false. */
async function start({ brands = true, on = true, screenshots }: { brands?: boolean; on?: boolean; screenshots?: ScreenshotProvider } = {}) {
  const root = await temporaryProject({ "src/design/landing/hero.frame.svelte": "<h1>Hero</h1>\n" });
  if (brands) {
    await cp(join(support, "pebble-project/brand"), join(root, "brand"), { recursive: true });
    await cp(join(support, "pebble-project/assets.json"), join(root, ASSETS));
  }
  const home = await temporaryDirectory("plugins");
  const list = join(home, "designplane-plugins.json");
  const plugin = join(await temporaryDirectory("download"), "pebble");
  await cp(join(support, "pebble"), plugin, { recursive: true });
  const add = async () => addPlugin(await checkPluginFolder(plugin), root, list);
  if (on) await add();
  const test = await startTestDaemon({}, { projectRoot: root, projectsFile: join(home, "designplane-projects.json"), ...(screenshots ? { screenshots } : {}) });
  await test.call("POST", "/origins", { origins: [], devServerOrigin: "http://localhost:5173" });
  const host = createDesignplaneToolHost(root);
  return {
    root, list, plugin, add, host, taken: test.screenshots.calls,
    tool: async (name: string, args: Record<string, unknown> = {}) => data(await host.call(name, args)),
    /** The message a call is refused with. */
    refused: async (args: Record<string, unknown>) => {
      const result = await host.call("screenshot_frame", args);
      expect(result.isError).toBe(true);
      return (data(result).error as { message: string }).message;
    },
    edit: async (change: (brands: Entry[]) => void) => {
      const file = JSON.parse(await readFile(join(root, ASSETS), "utf8")) as { brands: Entry[] };
      change(file.brands);
      await writeFile(join(root, ASSETS), JSON.stringify(file));
    },
  };
}
const svg = (width: number, height: number, color: string) => `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="${width}" height="${height}" fill="${color}"/></svg>`;

describe("what an agent is given for places", () => {
  it("has no tool and no request that adds or switches on a plugin", async () => {
    const { host, tool, root, list } = await start({ on: false });
    expect(host.registry.listTools().map(({ name }) => name).sort()).toEqual([
      "check", "claim_thread", "delete_frame", "get_selection", "get_thread", "list_frames", "list_projects", "list_threads", "promote_frame",
      "read_frame", "release_thread", "reply", "screenshot_frame", "set_layout", "set_status", "wait_for_thread", "write_frame",
    ]);
    expect(Object.keys(designplaneEndpoints).sort()).toEqual([
      "check", "deleteFrame", "events", "getLayout", "getPlaces", "getSelection", "getView", "info", "listFrames", "promoteFrame", "readFrame",
      "registerOrigins", "screenshot", "setLayout", "setSelection", "setView", "shutdown", "writeFrame",
    ]);
    expect(await tool("list_frames")).toMatchObject({ frames: [{ id: "landing/hero" }], plugins: [], assets: [], placeProblems: [] });
    expect(await pluginsOfProject(root, list)).toEqual([]);
  });

  it("says in the README and the skill what does not work, and that a person adds a plugin", async () => {
    const [readme, skill] = await Promise.all(["bare/README.md", "skills/designplane/SKILL.md"].map(async (path) => (await readFile(join(product, path), "utf8")).replace(/\s+/g, " ")));
    expect(readme).toContain("Links, hover effects and text selection do not work inside a place.");
    expect(readme).toContain("Only a person can add a plugin or switch one on");
    expect(skill).toContain("Only a person can add a plugin or switch one on.");
  });
});

describe("list_frames", () => {
  it("gives the types with their sizes, and each asset with its versions and places", async () => {
    const { tool, edit } = await start();
    await edit(([tern]) => { tern!.assets.card = { versions: { Calm: "brand/card-light.svg", Bold: "brand/code-card.svg" } }; });
    const listed = await tool("list_frames");
    expect(listed).toMatchObject({ assetsFile: ASSETS, placeProblems: [], plugins: [{ name: "pebble", assetTypes: [{ id: "card", width: 1200, height: 630 }, { id: "code-card" }, { id: "badge", width: 48, height: 48 }, { id: "sign" }] }] });
    const assets = listed.assets as { id: string }[];
    expect(assets.map(({ id }) => id)).toEqual(["asset:pebble/card/tern", "asset:pebble/code-card/tern", "asset:pebble/badge/tern", "asset:pebble/sign/tern", "asset:pebble/card/wren"]);
    expect(assets[0]).toMatchObject({ brand: "tern", type: "card", width: 1200, height: 630, versions: ["Calm", "Bold"] });
    // The post shows a badge too, but the viewer does not list it there.
    expect(assets[2]).toMatchObject({
      type: "badge", versions: [], shows: ["place:pebble/post/tern", "place:pebble/notes/tern", "place:pebble/shelf/tern"], viewer: ["place:pebble/notes/tern", "place:pebble/shelf/tern"],
    });
  });

  it("still gives the frames when assets.json cannot be read", async () => {
    const { tool, root } = await start();
    await rm(join(root, ASSETS));
    await mkdir(join(root, ASSETS));
    expect(await tool("list_frames")).toMatchObject({ frames: [{ id: "landing/hero" }], assets: [], placeProblems: [{ plugin: null }] });
  });
});

describe("the steps of the skill", () => {
  it.each(["missing", "corrupt"])("reports a %s enabled plugin manifest before asset problems", async (kind) => {
    const { root, list, tool } = await start();
    const [installed] = await pluginsOfProject(root, list);
    const manifest = join(installed!.folder, "plugin.json");
    if (kind === "missing") await rm(manifest);
    else await writeFile(manifest, "{");

    expect(await tool("check")).toMatchObject({
      ok: false, problems: [{ code: "plugin_invalid", message: expect.stringMatching(/pebble.*plugin\.json/i) }],
    });
    await writeFile(join(root, ASSETS), "{");
    expect(await tool("check")).toMatchObject({
      problems: [{ code: "plugin_invalid" }, { code: "assets_invalid" }],
    });
  });

  it("reports a missing assets.json while a plugin is on", async () => {
    const { tool } = await start({ brands: false });
    expect(await tool("check")).toMatchObject({
      ok: false, problems: [{ code: "assets_invalid", filePath: ASSETS, message: expect.stringContaining("There is no assets.json") }],
    });
  });

  it("add a brand, an asset and a version, show it in a place and keep a winner", async () => {
    const { root, tool, edit, taken } = await start({ brands: false });
    const before = await tool("list_frames") as { assetsFile: string; plugins: { assetTypes: { id: string; width: number; height: number }[] }[]; placeProblems: unknown[] };
    expect(before.placeProblems).toHaveLength(1);
    const { width, height } = before.plugins[0]!.assetTypes.find(({ id }) => id === "badge")!;
    await mkdir(join(root, "brand"));
    await writeFile(join(root, "brand/cove.svg"), svg(width, height, "#102030"));
    await writeFile(join(root, before.assetsFile), JSON.stringify({ brands: [{ id: "cove", name: "Cove", color: "#1f5f78", assets: { badge: "brand/cove.svg" } }] }));
    expect(await tool("list_frames")).toMatchObject({ placeProblems: [], assets: [{ id: "asset:pebble/badge/cove", viewer: ["place:pebble/notes/cove", "place:pebble/shelf/cove"] }] });

    await writeFile(join(root, "brand/cove-bold.svg"), svg(width, height, "#c03010"));
    await edit(([cove]) => { cove!.assets.badge = { versions: { Calm: "brand/cove.svg", Bold: "brand/cove-bold.svg" } }; });
    expect(await tool("screenshot_frame", { id: "asset:pebble/badge/cove", theme: "dark", versions: { badge: "Bold" } })).toEqual({ id: "asset:pebble/badge/cove", widths: [48], unavailableReason: null });
    expect(taken.at(-1)).toMatchObject({ urlPath: "/__designplane/asset/pebble/badge?brand=cove&theme=dark&version=badge%3ABold", widths: [48], exact: { width: 48, height: 48, note: null } });
    await tool("screenshot_frame", { id: "place:pebble/shelf/cove", asset: "badge", size: "close", versions: { badge: "Bold" } });
    expect(taken.at(-1)).toMatchObject({ urlPath: "/__designplane/place/pebble/shelf?brand=cove&asset=badge&theme=light&size=close&version=badge%3ABold", exact: { width: 390, height: 560, note: null } });

    await edit(([cove]) => { cove!.assets.badge = "brand/cove-bold.svg"; });
    await rm(join(root, "brand/cove.svg"));
    expect(await tool("check")).toEqual({ ok: true, problems: [] });
  });

  it("end with a check that names a missing file, an unknown type and a wrong size", async () => {
    const { root, tool, edit } = await start();
    await edit(([tern, wren]) => { tern!.assets.poster = "brand/sign.svg"; wren!.assets.badge = "brand/wide.svg"; });
    await writeFile(join(root, "brand/wide.svg"), svg(96, 48, "#102030"));
    await rm(join(root, "brand/code-card.svg"));
    const { ok, problems } = await tool("check") as { ok: boolean; problems: { code: string; message: string }[] };
    expect(ok).toBe(false);
    expect(problems.map(({ code }) => code).sort()).toEqual(["asset_size", "asset_type", "assets_invalid"]);
    const said = (code: string) => problems.find((each) => each.code === code)!.message;
    expect(said("assets_invalid")).toMatch(/tern: assets\.code-card: .*is not there/);
    expect(said("asset_type")).toBe("assets.json: tern: assets.poster: no plugin that is on has this asset type. They have: card, code-card, badge, sign.");
    expect(said("asset_size")).toMatch(/wren: assets\.badge: the picture is 96 × 48, and Badge of Pebble is 48 × 48/);
  });

  it("do not call a type unknown while a plugin cannot be read", async () => {
    const { root, list, plugin, tool, edit } = await start();
    await edit(([tern]) => { tern!.assets.poster = "brand/sign.svg"; });
    expect(((await tool("check")).problems as unknown[])).toHaveLength(1);
    const second = join(plugin, "../dune");
    await cp(plugin, second, { recursive: true });
    await writeFile(join(second, "plugin.json"), (await readFile(join(second, "plugin.json"), "utf8")).replace('"name": "pebble"', '"name": "dune"'));
    await addPlugin(await checkPluginFolder(second), root, list);
    expect(((await tool("check")).problems as unknown[])).toHaveLength(1);
    await rm((await pluginsOfProject(root, list)).find(({ name }) => name === "dune")!.folder, { recursive: true });
    expect((await tool("check")).problems).toMatchObject([{ code: "plugin_invalid", message: expect.stringContaining("dune") }]);
  });
});

describe("a picture that cannot be taken", () => {
  it("names the places that exist, also when one was removed", async () => {
    const { refused, tool, plugin, add, root, list, taken } = await start();
    const all = ["post", "notes", "shelf"].map((place) => `place:pebble/${place}/tern`);
    const wrens = ["place:pebble/post/wren", "place:pebble/notes/wren"];
    expect(await refused({ id: "place:pebble/moon/tern" })).toBe(`There is no place "place:pebble/moon/tern". These exist: ${[...all, ...wrens].join(", ")}.`);
    expect(await refused({ id: "asset:pebble/badge/wren" })).toContain("These exist: asset:pebble/card/tern, ");

    expect(await tool("screenshot_frame", { id: "place:pebble/shelf/tern" })).toMatchObject({ widths: [390] });
    const file = JSON.parse(await readFile(join(plugin, "plugin.json"), "utf8")) as { places: { id: string }[]; scenes: unknown[] };
    await writeFile(join(plugin, "plugin.json"), JSON.stringify({ ...file, places: file.places.filter(({ id }) => id !== "shelf") }));
    await add();
    const message = await refused({ id: "place:pebble/shelf/tern" });
    expect(message).toContain(`These exist: place:pebble/post/tern, place:pebble/notes/tern, ${wrens.join(", ")}.`);

    await switchPluginOff("pebble", root, list);
    expect(await refused({ id: "place:pebble/post/tern" })).toMatch(/None exists\. No plugin is on for this project, and only a person can add one\./);
    expect(taken).toHaveLength(1);
  });

  it("says what is wrong with an option", async () => {
    const { refused, edit, taken } = await start();
    await edit(([tern]) => { tern!.assets.card = { versions: { Calm: "brand/card-light.svg", Bold: "brand/code-card.svg" } }; });
    const post = "place:pebble/post/tern";
    expect(await refused({ id: post, versions: { card: "Loud" } })).toContain('no version "Loud" of "card". It has: Calm, Bold.');
    expect(await refused({ id: "place:pebble/shelf/tern", asset: "card" })).toContain("It shows: badge, sign.");
    expect(await refused({ id: post, widths: [390] })).toContain("size of its own");
    expect(await refused({ id: "asset:pebble/card/tern", size: "close" })).toContain("belong to a place");
    expect(await refused({ id: "landing/hero", theme: "dark" })).toContain("belong to a place or an asset");
    expect(taken).toEqual([]);
  });

  it("names the command that installs the headless browser", async () => {
    const screenshots = createPlaywrightProvider({ load: () => Promise.resolve({ chromium: { launch: () => Promise.reject(new Error("browserType.launch: Executable doesn't exist")) } }) });
    const { tool } = await start({ screenshots });
    expect((await tool("screenshot_frame", { id: "place:pebble/post/tern" })).unavailableReason).toContain(INSTALL_BROWSER_HINT);
  });
});
