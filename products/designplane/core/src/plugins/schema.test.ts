import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkProject, readAssetsFile, readPluginFile, readPluginPageFile } from "../node/index.js";
import { controlCharacter, printable } from "./messages.js";
import { placeUrlPath, readPlaceUrl } from "./address.js";
import { assetFile, assetFilePaths, type AssetsFile, assetVersions, BRAND_TEXTS, parseAssetsFile, parsePluginFile, PLUGIN_ICONS, PLUGIN_INTERFACE, type PluginFile, pluginFileSchema, pluginScenes } from "./schema.js";

const products = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const support = join(products, "e2e/test/support");
const pluginSource = await readFile(join(support, "pebble/plugin.json"), "utf8");
const assetsSource = await readFile(join(support, "pebble-project/assets.json"), "utf8");

type Json = Record<string, unknown>;
/** `source` with the field at `path` set, or taken out when `value` is undefined. */
function changed(source: string, path: readonly (string | number)[], value: unknown): string {
  const json = JSON.parse(source) as Json;
  let target = json as Record<string | number, unknown>;
  for (const part of path.slice(0, -1)) target = target[part] as Record<string | number, unknown>;
  const last = path.at(-1)!;
  if (value === undefined && Array.isArray(target)) target.splice(Number(last), 1);
  else if (value === undefined) delete target[last];
  else target[last] = value;
  return JSON.stringify(json);
}
const field = (path: readonly (string | number)[]) => path.reduce<string>((before, part) => (typeof part === "number" ? `${before}[${part}]` : before ? `${before}.${part}` : part), "");
function plugin(source = pluginSource): PluginFile {
  const read = parsePluginFile(source);
  if (read.status !== "ok") throw new Error(read.message);
  return read.plugin;
}
function pluginMessage(path: readonly (string | number)[], value: unknown): string {
  const read = parsePluginFile(changed(pluginSource, path, value));
  return read.status === "ok" ? "" : read.message;
}
function assetsMessage(path: readonly (string | number)[], value: unknown): string {
  const read = parseAssetsFile(changed(assetsSource, path, value));
  return read.status === "ok" ? "" : read.message;
}

describe("plugin.json", () => {
  it("is read as it is written", () => {
    expect(plugin()).toEqual(JSON.parse(pluginSource));
  });

  // [the field, a value that is refused]. The made-up plugin has a right value for every one of them.
  const wrong: [(string | number)[], unknown][] = [
    [["interface"], "1"], [["name"], "Pebble One"], [["title"], ""], [["version"], "one"], [["note"], "  "],
    [["assets"], []], [["scenes"], []], [["places"], []],
    [["assets", 0, "id"], "a/b"], [["assets", 0, "title"], 3], [["assets", 0, "width"], 0], [["assets", 0, "height"], 630.5],
    [["assets", 1, "standsFor"], []], [["assets", 1, "standsFor", 0], "nothing"], [["assets", 1, "standsFor", 0], "code-card"],
    [["assets", 1, "texts", "site"], 1], [["assets", 1, "texts", "place"], "x"], [["assets", 1, "texts", "title"], "{{letter}}"], [["assets", 1, "texts", "title"], "{{name"],
    [["assets", 1, "color"], "red"], [["assets", 1, "color"], "red;background:url(x)"], [["assets", 1, "color"], "#12345"],
    [["assets", 0, "marks", 0, "label"], ""], [["assets", 0, "marks", 0, "kind"], "hide"], [["assets", 0, "marks", 0, "x"], -1], [["assets", 0, "marks", 0, "y"], "0"],
    [["assets", 0, "marks", 0, "width"], 0], [["assets", 0, "marks", 0, "height"], 20_000], [["places", 0, "marks", "card", 1, "radius"], -2],
    [["assets", 0, "exports"], []], [["assets", 0, "exports", 0, "width"], 0], [["assets", 0, "exports", 0, "height"], null], [["assets", 2, "exports", 0, "note"], ""],
    [["scenes", 0, "id"], "-"], [["scenes", 1, "title"], ""], [["scenes", 1, "icon"], "house"],
    [["places", 0, "id"], "Post"], [["places", 0, "title"], ""], [["places", 0, "page"], "post.htm"], [["places", 0, "scene"], "sea"], [["places", 0, "icon"], "house"],
    [["places", 0, "whole", "width"], 0], [["places", 0, "whole", "height"], undefined], [["places", 0, "close", "height"], "560"],
    [["places", 1, "start"], 420], [["places", 2, "corners"], -1], [["places", 0, "sentence"], ""],
    [["places", 0, "finding", "text"], ""], [["places", 0, "finding", "assets", 0], "nothing"], [["places", 1, "finding", "theme"], "both"],
    [["places", 0, "marks", "card", 0, "kind"], "hide"], [["places", 2, "shows"], []], [["places", 2, "shows", 0], "nothing"],
    [["places", 0, "viewer", "card"], 0], [["places", 1, "light", 0], "sign"],
  ];
  it.each(wrong.map(([path, value]) => [field(path), path, value] as const))("refuses a wrong %s and names it", (name, path, value) => {
    const message = pluginMessage(path, value);
    expect(message.startsWith(`plugin.json: ${name}: `), message).toBe(true);
    expect(message).toMatch(/expected/i);
  });

  it.each([
    ["assets", 1, "standsFor"], ["assets", 1, "texts"], ["assets", 1, "color"], ["assets", 0, "marks"], ["assets", 2, "exports", 0, "note"],
    ["places", 0, "marks", "card", 1, "radius"], ["scenes", 1, "title"], ["scenes", 1, "icon"],
    ["places", 1, "start"], ["places", 2, "corners"], ["places", 0, "finding"], ["places", 1, "finding", "theme"], ["places", 0, "marks"], ["places", 1, "light"],
  ])("may lack %s", (...path) => {
    expect(pluginMessage(path, undefined)).toBe("");
  });

  it("limits both sides of an ICO export to 256 pixels", () => {
    const at = ["assets", 0, "exports", 0];
    expect(pluginMessage(at, { name: "bound.ICO", width: 256, height: 256 })).toBe("");
    for (const [width, height] of [[257, 256], [256, 257]]) {
      expect(pluginMessage(at, { name: "bound.ico", width, height })).toContain("256 pixels");
    }
  });

  it("refuses a field it does not know, at the top and inside", () => {
    expect(pluginMessage(["script"], "a.js")).toContain("plugin.json: script: unknown field");
    expect(pluginMessage(["places", 1, "whole", "depth"], 3)).toContain("plugin.json: places[1].whole.depth: unknown field");
    expect(pluginMessage(["a\u001b[2J"], 1)).toContain("a<U+001B>[2J: unknown field");
  });

  it("refuses another interface before anything else, and names both", () => {
    const other = changed(changed(pluginSource, ["interface"], 2), ["news"], true);
    const read = parsePluginFile(other);
    expect(read).toMatchObject({ status: "invalid" });
    expect(read.status === "invalid" && read.message).toMatch(/interface 2\..*interface 1\./);
    expect(PLUGIN_INTERFACE).toBe(1);
  });

  it("says that the interface is experimental, in the README and in the schema", async () => {
    for (const file of ["core/README.md", "core/src/plugins/schema.ts"]) expect(await readFile(join(products, file), "utf8"), file).toMatch(/experimental/);
  });

  it("refuses text that is not JSON", () => {
    expect(parsePluginFile("{ no")).toEqual({ status: "invalid", message: "plugin.json is not valid JSON." });
    expect(parsePluginFile("null")).toMatchObject({ status: "invalid" });
  });

  it("allows eleven icons and lists them when another is named", () => {
    const allowed = ["profile", "post", "phone", "chat", "work", "message", "rooms", "code", "browser", "search", "apps"];
    expect([...PLUGIN_ICONS]).toEqual(allowed);
    const message = pluginMessage(["places", 0, "icon"], "house");
    for (const icon of allowed) expect(message).toContain(`"${icon}"`);
  });

  it("refuses a type in a list that cannot be seen, that nobody knows, or whose number is taken", () => {
    expect(pluginMessage(["places", 2, "viewer", "card"], 3)).toContain('plugin.json: places[2].viewer.card: Expected an asset type that stands in "shows"');
    expect(pluginMessage(["places", 2, "viewer", "nothing"], 3)).toContain("places[2].viewer.nothing: Expected an asset type of this plugin");
    expect(pluginMessage(["places", 1, "viewer", "card"], 1)).toContain('places[1].viewer.card: Expected a number of its own, "post" has 1');
    // The badge can be seen in Pebble Post and is not in its list.
    const [post] = plugin().places;
    expect(post!.shows).toContain("badge");
    expect(post!.viewer).not.toHaveProperty("badge");
  });

  it("refuses marks, a finding and a light file of a type that is not seen in the place", () => {
    expect(pluginMessage(["places", 2, "marks"], { card: [{ label: "Cut", kind: "cut", x: 0, y: 0, width: 1, height: 1 }] })).toContain("places[2].marks.card");
    expect(pluginMessage(["places", 2, "finding"], { text: "Cut", assets: ["card"] })).toContain("places[2].finding.assets[0]");
    expect(pluginMessage(["places", 2, "light"], ["card"])).toContain("places[2].light[0]");
  });

  it("refuses names that stand twice", () => {
    expect(pluginMessage(["assets", 3, "id"], "badge")).toContain("assets[3].id");
    expect(pluginMessage(["scenes", 1, "id"], "shore")).toContain("scenes[1].id");
    expect(pluginMessage(["places", 1, "id"], "post")).toContain("places[1].id");
    expect(pluginMessage(["places", 1, "page"], "Post.html")).toContain("places[1].page");
    expect(pluginMessage(["places", 0, "shows", 1], "card")).toContain("places[0].shows[1]");
  });

  it("refuses a page outside the plugin's folder", () => {
    for (const page of ["../post.html", "/post.html", "a/../post.html", "a\\post.html", "https://pebble.example/post.html", "./.html"]) expect(pluginMessage(["places", 0, "page"], page), page).toContain("places[0].page: Expected an .html file inside");
    expect(pluginMessage(["places", 0, "page"], "pages/post.html")).toBe("");
  });

  it("refuses an export name with a path, one that stands twice, and another ending", () => {
    for (const name of ["a/card.png", "../card.png", "a\\card.png", ".png", "card.gif", "card.png.exe", "card"]) expect(pluginMessage(["assets", 0, "exports", 0, "name"], name), name).toContain("assets[0].exports[0].name: Expected a file name");
    expect(pluginMessage(["assets", 0, "exports", 1, "name"], "Card.png")).toContain("assets[0].exports[1].name: Expected a name of its own");
    expect(pluginMessage(["assets", 3, "exports", 0, "name"], "card.png")).toContain("assets[3].exports[0].name");
  });

  const controls = [["a line break", "\n", "U+000A"], ["a terminal code", "\u001b[2J", "U+001B"], ["a sign that turns the direction", "\u202e", "U+202E"]] as const;
  const texts: (string | number)[][] = [["name"], ["title"], ["version"], ["note"], ["places", 0, "title"], ["places", 0, "sentence"], ["places", 0, "page"], ["assets", 0, "marks", 0, "label"], ["assets", 0, "exports", 0, "name"], ["assets", 2, "exports", 0, "note"], ["assets", 1, "texts", "title"], ["scenes", 1, "title"], ["places", 0, "finding", "text"]];
  it.each(controls)("refuses %s in every text, and its message holds none", (_, character, code) => {
    for (const path of texts) {
      const message = pluginMessage(path, `Peb${character}ble`);
      expect(message, field(path)).toContain(`plugin.json: ${field(path)}: `);
      expect(message, field(path)).toContain(code);
      expect(controlCharacter(message), field(path)).toBeNull();
    }
    // The name of a field is a text of the file too.
    const message = pluginMessage(["places", 0, "viewer", `a${character}`], 1);
    expect(message).toContain(`places[0].viewer.a<${code}>`);
    expect(controlCharacter(message)).toBeNull();
  });

  it("shows control characters as their codes", () => {
    expect(printable("a\r\n\u009b\u2066b\u2028")).toBe("a<U+000D><U+000A><U+009B><U+2066>b<U+2028>");
    expect(printable("Größe 日本 👩‍💻")).toBe("Größe 日本 👩‍💻");
  });

  it.each([0, 1, 2])("reads the other places the same without place %i", (index) => {
    const all = plugin();
    const fewer = plugin(changed(pluginSource, ["places", index], undefined));
    expect(fewer.places).toEqual(all.places.filter((_, at) => at !== index));
    expect({ ...fewer, places: [] }).toEqual({ ...all, places: [] });
  });
});

describe("pluginScenes", () => {
  const named = (value: PluginFile) => pluginScenes(value).map(({ title, icon, places }) => ({ title, icon, places: places.map(({ id }) => id) }));

  it("names a scene without a title after its places", () => {
    expect(named(plugin())).toEqual([
      { title: "Pebble Post and Pebble Notes", icon: "post", places: ["post", "notes"] },
      // One place: its own icon, whatever the scene says.
      { title: "At home", icon: "apps", places: ["shelf"] },
    ]);
  });

  it("keeps the names and icons right when places are taken out", () => {
    expect(named(plugin(changed(pluginSource, ["places", 0], undefined)))[0]).toEqual({ title: "Pebble Notes", icon: "chat", places: ["notes"] });
    expect(named(plugin(changed(pluginSource, ["places", 2], undefined))).map(({ title }) => title)).toEqual(["Pebble Post and Pebble Notes"]);
    const three = plugin(changed(changed(pluginSource, ["places", 2, "scene"], "shore"), ["scenes", 0, "icon"], "phone"));
    expect(named(three)).toEqual([{ title: "Pebble Post, Pebble Notes and Pebble Shelf", icon: "phone", places: ["post", "notes", "shelf"] }]);
  });
});

describe("assets.json", () => {
  it("is read as it is written", () => {
    expect(parseAssetsFile(assetsSource)).toEqual({ status: "ok", assets: JSON.parse(assetsSource) as AssetsFile });
  });

  it("needs a brand's id, name, colour and assets, and nothing else", () => {
    for (const name of BRAND_TEXTS.filter((text) => text !== "name")) expect(assetsMessage(["brands", 0, name], undefined), name).toBe("");
    for (const name of ["id", "name", "color", "assets"]) expect(assetsMessage(["brands", 0, name], undefined), name).toContain(`assets.json: brands[0].${name}: `);
  });

  it.each([
    [["brands"], []], [["brands", 0, "id"], "Tern!"], [["brands", 1, "id"], "tern"], [["brands", 0, "domain"], "https://tern.example"], [["brands", 0, "title"], "a\nb"],
    [["brands", 0, "color"], "red;background:url(x)"], [["brands", 0, "color"], "#12"], [["brands", 0, "assets", "Card"], "a.png"], [["brands", 0, "assets", "badge", "light"], undefined], [["brands", 0, "colour"], "#fff"],
  ] as [(string | number)[], unknown][])("refuses a wrong value in %j and names it", (path, value) => {
    const message = assetsMessage(path, value);
    expect(message).toContain(`assets.json: ${field(path.slice(0, 3))}`);
    expect(message).toMatch(/expected/i);
    expect(controlCharacter(message)).toBeNull();
  });

  it("takes #rgb and #rrggbb only", () => {
    for (const color of ["#abc", "#A1B2C3"]) expect(assetsMessage(["brands", 0, "color"], color)).toBe("");
    for (const color of ["#abcd", "#a1b2c3ff", "abc", "rgb(1,2,3)", "#abc;"]) expect(assetsMessage(["brands", 0, "color"], color), color).toContain("brands[0].color: Expected a colour as #rgb or #rrggbb");
  });

  it("refuses an address, and a path out of the project", () => {
    for (const path of ["https://tern.example/a.png", "//tern.example/a.png", "data:image/png;base64,AA", "file:///a.png", "\\\\host\\a.png", "/etc/a.png", "C:\\a.png", "../a.png", "brand/../../a.png", "brand\\..\\a.png", "..", "a.png?x", "brand/"]) {
      expect(assetsMessage(["brands", 0, "assets", "card"], path), path).toContain("brands[0].assets.card: Expected a path inside the project");
      expect(assetsMessage(["brands", 0, "assets", "card", "dark"], path), path).toContain("brands[0].assets.card");
    }
    for (const path of ["brand/a.png", "./brand/a.png", "brand/a..b.png"]) expect(assetsMessage(["brands", 0, "assets", "card"], path), path).toBe("");
  });
});

describe("the files on disk", () => {
  let root: string;
  let outside: string;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "designplane-plugins-")));
    outside = await realpath(await mkdtemp(join(tmpdir(), "designplane-plugins-outside-")));
    await mkdir(join(root, "src/design"), { recursive: true });
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });

  it("are right, missing or wrong with a message", async () => {
    expect(await readPluginFile(join(support, "pebble"))).toMatchObject({ status: "ok", plugin: { name: "pebble" } });
    expect(await readPluginFile(root)).toEqual({ status: "missing" });
    expect(await readAssetsFile(root)).toEqual({ status: "missing" });
    await writeFile(join(root, "src/design/assets.json"), assetsSource);
    expect(await readAssetsFile(root)).toMatchObject({ status: "ok" });
    await writeFile(join(root, "src/design/assets.json"), "[]");
    expect(await readAssetsFile(root)).toMatchObject({ status: "invalid" });
  });

  it("leaves a project's own assets.json alone when no plugin is on", async () => {
    await writeFile(join(root, "src/design/assets.json"), '{"images":[]}');
    expect(await checkProject(root, undefined, join(root, "plugins.json"))).toEqual({ ok: true, problems: [] });
  });

  it("bounds both manifests and installed pages", async () => {
    const padding = " ".repeat(1024 * 1024);
    await writeFile(join(root, "src/design/assets.json"), assetsSource + padding);
    await writeFile(join(root, "plugin.json"), pluginSource + padding);
    await writeFile(join(root, "post.html"), "<html></html>" + padding);
    expect(await readAssetsFile(root)).toMatchObject({ status: "invalid", message: expect.stringContaining("larger than") });
    await expect(readPluginFile(root)).rejects.toThrow(/larger than/);
    await expect(readPluginPageFile(root, "post.html")).rejects.toThrow(/larger than/);
  });

  it("do not follow a link out of the project", async () => {
    await writeFile(join(outside, "card.png"), "");
    await symlink(outside, join(root, "brand"));
    await writeFile(join(root, "src/design/assets.json"), changed(assetsSource, ["brands", 0, "assets"], { card: { light: "a.png", dark: "brand/card.png" } }));
    const read = await readAssetsFile(root);
    expect(read).toEqual({ status: "invalid", message: "The path in assets.json, brands[0].assets.card.dark, leaves the project through a symbolic link." });
    await rm(join(root, "src/design/assets.json"));
    await writeFile(join(outside, "assets.json"), assetsSource);
    await symlink(join(outside, "assets.json"), join(root, "src/design/assets.json"));
    expect(await readAssetsFile(root)).toMatchObject({ status: "invalid" });
  });
});

it("the made-up plugin is in no package that is published", async () => {
  expect(JSON.parse(await readFile(join(products, "e2e/package.json"), "utf8"))).toMatchObject({ private: true });
  for (const name of ["core", "vite", "cli", "web"]) {
    const manifest = JSON.parse(await readFile(join(products, name, "package.json"), "utf8")) as { files?: string[] };
    for (const entry of manifest.files ?? []) expect(entry, name).not.toMatch(/\.\./);
    const sources = (await readdir(join(products, name, "src"), { recursive: true })).filter((file) => /\.(ts|svelte)$/.test(file) && !/\.test\.ts$|test-support/.test(file));
    for (const file of sources) expect(/pebble/i.exec(await readFile(join(products, name, "src", file), "utf8")), `${name}/${file}`).toBeNull();
  }
});

it("the schema allows no other top field", () => {
  expect(Object.keys(pluginFileSchema.shape)).toEqual(["interface", "name", "title", "version", "note", "assets", "scenes", "places"]);
});

describe("versions of an asset", () => {
  const versions = { Blue: "brand/blue.svg", Red: { light: "brand/red.svg", dark: "brand/red-dark.svg" } };
  const read = parseAssetsFile(changed(assetsSource, ["brands", 0, "assets", "card"], { versions }));
  if (read.status !== "ok") throw new Error(read.message);
  const brand = read.assets.brands[0]!;

  it("has names, and gives the first where none or an unknown one is asked for", () => {
    expect(assetVersions(brand.assets["card"])).toEqual(["Blue", "Red"]);
    expect(assetVersions(brand.assets["badge"])).toEqual([]);
    expect(assetVersions(undefined)).toEqual([]);
    expect(assetFile(brand, "card")).toBe("brand/blue.svg");
    expect(assetFile(brand, "card", "Red")).toEqual(versions.Red);
    for (const name of ["Green", "constructor"]) expect(assetFile(brand, "card", name)).toBe("brand/blue.svg");
    expect(assetFile(brand, "sign", "Red")).toBe("brand/sign.svg");
    expect(assetFile(brand, "constructor")).toBeUndefined();
  });

  it("names every file with the version it belongs to", () => {
    expect(assetFilePaths(brand).slice(0, 3)).toEqual([
      { field: 'assets.card.versions["Blue"]', path: "brand/blue.svg" },
      { field: 'assets.card.versions["Red"].light', path: "brand/red.svg" },
      { field: 'assets.card.versions["Red"].dark', path: "brand/red-dark.svg" },
    ]);
  });

  it("refuses none at all, one without a name, and a path that leads out", () => {
    for (const wrong of [{}, { "": "a.svg" }, { Blue: "../a.svg" }, { Blue: { versions } }]) {
      const message = assetsMessage(["brands", 0, "assets", "card"], { versions: wrong });
      expect(message).toContain("brands[0].assets.card");
      expect(message).toContain("Expected ");
    }
  });

  it("stands in the address of a place only where another than the first is shown", () => {
    const address = { plugin: "pebble", place: "post", brand: "tern", asset: "card", theme: "light", size: "whole" } as const;
    expect(placeUrlPath({ ...address, versions: {} })).toBe(placeUrlPath(address));
    const chosen = { ...address, versions: { card: "Red: 2 & more", badge: "Ä" } };
    expect(readPlaceUrl(placeUrlPath(chosen))).toEqual({ address: chosen, inner: false });
    expect(readPlaceUrl(`${placeUrlPath(address)}&version=Card%3ARed`)?.address).toBeNull();
    expect(readPlaceUrl(`${placeUrlPath(address)}&version=card%3A`)?.address).toBeNull();
  });
});
