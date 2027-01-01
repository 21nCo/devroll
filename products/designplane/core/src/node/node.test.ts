import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_WIDTHS, layoutFileSchema, normaliseScreenPath, SCREEN_PATH_MAX_LENGTH, screenOfTileId, screenPathSchema, screenTileId, screenUrlPath, type LayoutFile } from "../contract.js";
import {
  checkProject,
  deleteFrame,
  discoverFrames,
  findVariantsSlots,
  frameIdFromPath,
  framePathFromId,
  loadProjectConfig,
  normaliseLayout,
  promoteFrame,
  screenFrames,
  readDaemonInfo,
  readFrame,
  readLayout,
  readLayoutFile,
  resolveFramesDirectory,
  rewriteRelativeImports,
  scanFrames,
  sha256Hex,
  writeFrame,
  writeLayout,
} from "./index.js";

let root: string;
let outside: string;

async function put(relativePath: string, content = ""): Promise<void> {
  const path = join(root, relativePath);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "designplane-core-")));
  outside = await realpath(await mkdtemp(join(tmpdir(), "designplane-outside-")));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

describe("frame ids and paths", () => {
  it("maps paths to ids and back", () => {
    expect(frameIdFromPath("landing/hero.frame.svelte")).toBe("landing/hero");
    expect(frameIdFromPath("hero.frame.tsx")).toBe("_/hero");
    expect(framePathFromId("landing/hero", "svelte")).toBe("landing/hero.frame.svelte");
    expect(framePathFromId("_/hero", "tsx")).toBe("hero.frame.tsx");
  });

  it("refuses names and places that are not frames", () => {
    for (const path of ["landing/Hero.frame.svelte", "landing/hero.svelte", "a/b/hero.frame.svelte", "Landing/hero.frame.svelte", "_/hero.frame.svelte", "landing/hero.frame.vue"]) {
      expect(frameIdFromPath(path), path).toBeNull();
    }
    expect(() => framePathFromId("../escape", "svelte")).toThrow();
  });
});

describe("discoverFrames", () => {
  it("returns frames sorted by id with framework, paths and warnings", async () => {
    await put("src/design/landing/hero.frame.svelte", `<script>import { page } from "$app/state"; import secret from "$env/static/private"; import db from "$lib/server/db";</script>`);
    await put("src/design/landing/footer.frame.tsx", `import React from "react";\nexport default function Footer() { return <footer />; }`);
    await put("src/design/top.frame.jsx", "export default () => null;");
    await put("src/design/landing/notes.md", "not a frame");
    const frames = await discoverFrames(root, "src/design");
    expect(frames.map((frame) => frame.id)).toEqual(["_/top", "landing/footer", "landing/hero"]);
    expect(frames[1]).toEqual({
      id: "landing/footer", screen: "landing", name: "footer", framework: "react",
      filePath: "src/design/landing/footer.frame.tsx", urlPath: "/__designplane/frame/landing/footer", warnings: [],
    });
    expect(frames[2]?.framework).toBe("svelte");
    expect(frames[2]?.warnings).toHaveLength(3);
    expect(frames[2]?.warnings.join("\n")).toContain("$app/state");
  });

  it("has no frames when the directory is missing, and reports badly named files", async () => {
    expect(await discoverFrames(root)).toEqual([]);
    await put("src/design/landing/Footer.frame.svelte");
    await put("src/design/a/b/deep.frame.svelte");
    await put("src/design/landing/hero.frame.svelte");
    await put("src/design/landing/hero.frame.tsx");
    const scan = await scanFrames(root);
    expect(scan.frames.map((frame) => frame.id)).toEqual(["landing/hero"]);
    expect(scan.invalid.map((entry) => entry.filePath).sort()).toEqual([
      "src/design/a/b/deep.frame.svelte", "src/design/landing/Footer.frame.svelte", "src/design/landing/hero.frame.tsx",
    ]);
  });

  it("does not read a frame file that is a symbolic link", async () => {
    await writeFile(join(outside, "secret.svelte"), "secret");
    await mkdir(join(root, "src/design/landing"), { recursive: true });
    await symlink(join(outside, "secret.svelte"), join(root, "src/design/landing/leak.frame.svelte"));
    expect(await discoverFrames(root)).toEqual([]);
  });
});

describe("layout", () => {
  const frame = (id: string) => {
    const [screen, name] = id.split("/") as [string, string];
    return { id, screen, name, framework: "svelte" as const, filePath: `src/design/${id}.frame.svelte`, urlPath: `/__designplane/frame/${id}`, warnings: [] };
  };

  it("builds a default layout from the frames", () => {
    expect(normaliseLayout(null, [frame("landing/hero"), frame("landing/footer"), frame("pricing/table")])).toEqual({
      schemaVersion: 1, widths: [...DEFAULT_WIDTHS],
      screens: [{ name: "landing", frames: ["landing/hero", "landing/footer"] }, { name: "pricing", frames: ["pricing/table"] }],
      routes: [], tiles: {},
    });
    expect(normaliseLayout(null, [], [320])).toMatchObject({ widths: [320], screens: [] });
  });

  it("drops unknown ids, appends missing frames, and keeps order, titles, routes and widths", () => {
    const stored: LayoutFile = {
      schemaVersion: 1, widths: [390, 1440],
      screens: [
        { name: "pricing", title: "Pricing", frames: ["pricing/table", "pricing/gone", "landing/hero"] },
        { name: "empty", frames: ["empty/gone"] },
        { name: "landing", frames: ["landing/footer"] },
      ],
      routes: [{ id: "route-home", title: "Home", urlPath: "/" }],
      tiles: { "pricing/table": { widths: [768] }, "pricing/gone": { hidden: true }, "route-home": { hidden: true } },
    };
    const result = normaliseLayout(stored, [frame("landing/footer"), frame("landing/hero"), frame("pricing/table"), frame("new/one")]);
    expect(result.screens).toEqual([
      { name: "pricing", title: "Pricing", frames: ["pricing/table"] },
      { name: "landing", frames: ["landing/footer", "landing/hero"] },
      { name: "new", frames: ["new/one"] },
    ]);
    expect(result.widths).toEqual([390, 1440]);
    expect(result.routes).toEqual(stored.routes);
    expect(Object.keys(result.tiles).sort()).toEqual(["pricing/table", "route-home"]);
    expect(layoutFileSchema.safeParse(result).success).toBe(true);
  });

  it("names a screen's whole page", () => {
    expect(screenTileId("landing")).toBe("screen:landing");
    expect(screenUrlPath("_")).toBe("/__designplane/screen/_");
    expect(screenOfTileId("screen:landing")).toBe("landing");
    expect(screenOfTileId("screen:_")).toBe("_");
    expect(screenOfTileId("screen:../etc")).toBeNull();
    expect(screenOfTileId("landing/hero")).toBeNull();
  });

  it("keeps the tile entry of a screen's whole page while the screen has frames", () => {
    const stored: LayoutFile = {
      schemaVersion: 1, widths: [390], screens: [], routes: [],
      tiles: { "screen:landing": { hidden: true }, "screen:gone": { hidden: true }, "screen:Bad name": { hidden: true } },
    };
    expect(normaliseLayout(stored, [frame("landing/hero")]).tiles).toEqual({ "screen:landing": { hidden: true } });
  });

  it("orders a screen's frames as the layout does, then the unlisted ones by id", () => {
    const frames = [frame("landing/cta"), frame("landing/footer"), frame("landing/hero"), frame("landing/nav"), frame("pricing/table")];
    const stored: LayoutFile = {
      schemaVersion: 1, widths: [390], routes: [], tiles: {},
      screens: [{ name: "landing", frames: ["landing/nav", "landing/gone", "landing/hero", "pricing/table"] }],
    };
    expect(screenFrames(stored, frames, "landing").map(({ id }) => id)).toEqual(["landing/nav", "landing/hero", "landing/cta", "landing/footer"]);
    expect(screenFrames(null, frames, "landing").map(({ id }) => id)).toEqual(["landing/cta", "landing/footer", "landing/hero", "landing/nav"]);
    expect(screenFrames(stored, frames, "pricing").map(({ id }) => id)).toEqual(["pricing/table"]);
    expect(screenFrames(stored, frames, "missing")).toEqual([]);
  });

  it("accepts a screen path that names one place in the app", () => {
    for (const path of ["/", "/pricing", "/pricing/", "/docs/getting-started", "/a%20b"]) expect(screenPathSchema.safeParse(path).success, path).toBe(true);
    for (const path of ["", "pricing", "//evil.example", "/pricing?plan=pro", "/pricing#faq", "/two words", "/back\\slash", `/${"a".repeat(SCREEN_PATH_MAX_LENGTH)}`]) {
      expect(screenPathSchema.safeParse(path).success, path).toBe(false);
    }
    expect(normaliseScreenPath("/pricing/")).toBe("/pricing");
    expect(normaliseScreenPath("/")).toBe("/");
    expect(normaliseScreenPath("//")).toBe("/");
  });

  it("refuses two screens with the same path, whatever the trailing slash", () => {
    const layout = (screens: LayoutFile["screens"]): LayoutFile => ({ schemaVersion: 1, widths: [390], screens, routes: [], tiles: {} });
    expect(layoutFileSchema.safeParse(layout([{ name: "landing", frames: [] }, { name: "pricing", frames: [] }])).success).toBe(true);
    expect(layoutFileSchema.safeParse(layout([{ name: "landing", path: "/", frames: [] }, { name: "pricing", path: "/pricing", frames: [] }])).success).toBe(true);
    const clash = layoutFileSchema.safeParse(layout([{ name: "pricing", path: "/pricing", frames: [] }, { name: "plans", path: "/pricing/", frames: [] }]));
    expect(clash.success).toBe(false);
    expect(clash.error?.issues[0]).toMatchObject({ path: ["screens", 1, "path"], message: "Screens pricing and plans have the same path /pricing" });
    expect(layoutFileSchema.safeParse(layout([{ name: "landing", path: "/pricing?x=1", frames: [] }])).success).toBe(false);
  });

  it("keeps a screen's path, without its trailing slash", async () => {
    const stored: LayoutFile = {
      schemaVersion: 1, widths: [390], routes: [], tiles: {},
      screens: [{ name: "landing", path: "/", frames: ["landing/hero"] }, { name: "pricing", title: "Plans", path: "/pricing/", frames: [] }],
    };
    const result = normaliseLayout(stored, [frame("landing/hero"), frame("pricing/table")]);
    expect(result.screens).toEqual([
      { name: "landing", path: "/", frames: ["landing/hero"] },
      { name: "pricing", title: "Plans", path: "/pricing", frames: ["pricing/table"] },
    ]);
    await writeLayout(root, undefined, result);
    expect((await readLayout(root))?.screens[1]?.path).toBe("/pricing");
    const clash = { ...result, screens: [{ name: "landing", path: "/", frames: [] }, { name: "pricing", path: "/", frames: [] }] };
    await expect(writeLayout(root, undefined, clash)).rejects.toThrow(/same path/);
    await put("src/design/designplane.json", JSON.stringify(clash));
    expect(await readLayoutFile(root)).toMatchObject({ status: "invalid", message: expect.stringContaining("same path") });
  });

  it("does not write through a frames directory that links out of the project", async () => {
    await mkdir(join(root, "src"), { recursive: true });
    await symlink(outside, join(root, "src/design"));
    await expect(writeLayout(root, undefined, normaliseLayout(null, []))).rejects.toMatchObject({ code: "invalid_path" });
    await expect(readFile(join(outside, "designplane.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("writes atomically and reads back; a missing or broken file reads as null", async () => {
    expect(await readLayout(root)).toBeNull();
    const layout = normaliseLayout(null, [frame("landing/hero")]);
    await writeLayout(root, undefined, layout);
    expect(await readLayout(root)).toEqual(layout);
    await put("src/design/designplane.json", "{ nope");
    expect(await readLayout(root)).toBeNull();
    await expect(writeLayout(root, undefined, { ...layout, widths: [] })).rejects.toThrow();
  });
});

describe("project config", () => {
  it("defaults when there is no config file", async () => {
    const config = await loadProjectConfig(root);
    expect(config).toEqual({});
    expect(resolveFramesDirectory(config)).toBe("src/design");
  });

  it("loads JSON and JavaScript configs", async () => {
    await put("designplane.config.json", JSON.stringify({ framesDirectory: "./src/lib/design/", widths: [390], devCommand: ["pnpm", "dev"] }));
    const config = await loadProjectConfig(root);
    expect(config.devCommand).toEqual(["pnpm", "dev"]);
    expect(resolveFramesDirectory(config)).toBe("src/lib/design");
    await rm(join(root, "designplane.config.json"));
    await put("designplane.config.mjs", `export default { setup: ["src/app.css"] };`);
    expect(await loadProjectConfig(root)).toEqual({ setup: ["src/app.css"] });
  });

  it("refuses a config that does not match the schema or points outside the project", async () => {
    await put("designplane.config.json", JSON.stringify({ widths: [10] }));
    await expect(loadProjectConfig(root)).rejects.toThrow(/not a valid Designplane config/);
    await put("designplane.config.json", JSON.stringify({ framesDirectory: "../elsewhere" }));
    await expect(loadProjectConfig(root)).rejects.toThrow(/inside the project/);
    await put("designplane.config.json", JSON.stringify({ framesDirectory: ".designplane/frames" }));
    await expect(loadProjectConfig(root)).rejects.toThrow(/cannot be inside/);
  });
});

describe("readDaemonInfo", () => {
  const info = { host: "127.0.0.1", port: 4100, token: "test-token", startedAt: "2026-01-01T00:00:00.000Z", devServerOrigin: null, version: "0.0.1" };

  it("returns the daemon whose process is alive", async () => {
    expect(await readDaemonInfo(root)).toBeNull();
    await put(".designplane/daemon.json", JSON.stringify({ ...info, pid: process.pid, projectRoot: root }));
    expect(await readDaemonInfo(root)).toMatchObject({ port: 4100, pid: process.pid });
  });

  it("returns null for a dead process or a broken file", async () => {
    await put(".designplane/daemon.json", JSON.stringify({ ...info, pid: 2 ** 22 + 12345, projectRoot: root }));
    expect(await readDaemonInfo(root)).toBeNull();
    await put(".designplane/daemon.json", "{");
    expect(await readDaemonInfo(root)).toBeNull();
    await put(".designplane/daemon.json", JSON.stringify({ port: "x" }));
    expect(await readDaemonInfo(root)).toBeNull();
  });
});

describe("writeFrame, readFrame and deleteFrame", () => {
  it("creates a frame, guessing the framework from the source", async () => {
    const svelte = await writeFrame(root, undefined, { id: "landing/hero", source: "<h1>Hello</h1>\n" });
    expect(svelte).toMatchObject({ created: true, frame: { framework: "svelte", filePath: "src/design/landing/hero.frame.svelte" } });
    const react = await writeFrame(root, undefined, { id: "landing/footer", source: "export default function Footer() { return null; }" });
    expect(react.frame.filePath).toBe("src/design/landing/footer.frame.tsx");
    const read = await readFrame(root, undefined, "landing/hero");
    expect(read).toEqual({ frame: svelte.frame, source: "<h1>Hello</h1>\n", sha256: sha256Hex("<h1>Hello</h1>\n") });
    expect(read.sha256).toBe(svelte.sha256);
  });

  it("applies the sha256 precondition", async () => {
    const first = await writeFrame(root, undefined, { id: "landing/hero", source: "one", expectedSha256: "absent" });
    await expect(writeFrame(root, undefined, { id: "landing/hero", source: "two", expectedSha256: "absent" })).rejects.toMatchObject({ code: "exists" });
    await expect(writeFrame(root, undefined, { id: "landing/hero", source: "two", expectedSha256: sha256Hex("other") })).rejects.toMatchObject({ code: "conflict" });
    await expect(writeFrame(root, undefined, { id: "landing/new", source: "two", expectedSha256: first.sha256 })).rejects.toMatchObject({ code: "conflict" });
    const second = await writeFrame(root, undefined, { id: "landing/hero", source: "two", expectedSha256: first.sha256 });
    expect(second.created).toBe(false);
    expect(await readFile(join(root, "src/design/landing/hero.frame.svelte"), "utf8")).toBe("two");
  });

  it("replaces the other framework's file when the framework changes", async () => {
    await writeFrame(root, undefined, { id: "landing/hero", source: "<h1>x</h1>" });
    const result = await writeFrame(root, undefined, { id: "landing/hero", framework: "react", source: "export default () => null;" });
    expect(result).toMatchObject({ created: false, frame: { framework: "react" } });
    expect((await discoverFrames(root)).map((frame) => frame.filePath)).toEqual(["src/design/landing/hero.frame.tsx"]);
  });

  it("refuses ids that are not frame ids and paths that escape through links", async () => {
    await expect(writeFrame(root, undefined, { id: "../../etc/passwd", source: "x" })).rejects.toMatchObject({ code: "invalid_request" });
    await mkdir(join(root, "src/design"), { recursive: true });
    await symlink(outside, join(root, "src/design/landing"));
    await expect(writeFrame(root, undefined, { id: "landing/hero", source: "x" })).rejects.toMatchObject({ code: "invalid_path" });
    await expect(readFile(join(outside, "hero.frame.svelte"), "utf8")).rejects.toThrow();
    await mkdir(join(root, "src/elsewhere"), { recursive: true });
    await symlink(join(root, "src/elsewhere"), join(root, "src/design/inner"));
    await expect(writeFrame(root, undefined, { id: "inner/hero", source: "x" })).rejects.toMatchObject({ code: "invalid_path" });
  });

  it("refuses a screen name that no frame could be found under, before it writes", async () => {
    await expect(writeFrame(root, undefined, { id: "_draft/hero", source: "x" })).rejects.toMatchObject({ code: "invalid_request" });
    await expect(readFile(join(root, "src/design/_draft/hero.frame.svelte"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses a frame file that is a symbolic link", async () => {
    await writeFile(join(outside, "target.svelte"), "outside");
    await mkdir(join(root, "src/design/landing"), { recursive: true });
    await symlink(join(outside, "target.svelte"), join(root, "src/design/landing/hero.frame.svelte"));
    await expect(writeFrame(root, undefined, { id: "landing/hero", source: "x" })).rejects.toMatchObject({ code: "invalid_path" });
    await expect(readFrame(root, undefined, "landing/hero")).rejects.toMatchObject({ code: "invalid_path" });
    expect(await readFile(join(outside, "target.svelte"), "utf8")).toBe("outside");
  });

  it("deletes a frame and reports a missing one", async () => {
    await writeFrame(root, undefined, { id: "landing/hero", source: "x" });
    expect((await deleteFrame(root, undefined, "landing/hero")).id).toBe("landing/hero");
    await expect(deleteFrame(root, undefined, "landing/hero")).rejects.toMatchObject({ code: "not_found" });
    await expect(readFrame(root, undefined, "landing/hero")).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("promoteFrame", () => {
  it("rewrites relative specifiers for the new location and leaves the rest", () => {
    const source = `import A from "./parts/a.svelte";\nimport "../app.css";\nimport { x } from "$lib/x";\nconst lazy = import('../../lib/lazy.js');\n`;
    const result = rewriteRelativeImports(source, "/p/src/design/landing", "/p/src/routes");
    expect(result.rewritten).toBe(3);
    expect(result.source).toBe(`import A from "../design/landing/parts/a.svelte";\nimport "../design/app.css";\nimport { x } from "$lib/x";\nconst lazy = import('../lib/lazy.js');\n`);
  });

  it("moves the file, drops .frame from its name and keeps imports resolving", async () => {
    await put("src/lib/Button.svelte", "<button />");
    await writeFrame(root, undefined, { id: "landing/hero", source: `<script>import Button from "../../lib/Button.svelte";</script>\n<Button />\n` });
    const result = await promoteFrame(root, undefined, { id: "landing/hero", to: "src/routes/Hero" });
    expect(result).toEqual({ from: "src/design/landing/hero.frame.svelte", to: "src/routes/Hero.svelte", framework: "svelte", rewrittenImports: 1, overwritten: false });
    expect(await readFile(join(root, "src/routes/Hero.svelte"), "utf8")).toContain(`from "../lib/Button.svelte"`);
    expect(await discoverFrames(root)).toEqual([]);
  });

  it("places the file in a folder when the target ends with a slash", async () => {
    await writeFrame(root, undefined, { id: "landing/hero", framework: "react", source: "export default () => null;" });
    expect((await promoteFrame(root, undefined, { id: "landing/hero", to: "src/components/" })).to).toBe("src/components/hero.tsx");
  });

  it("refuses to overwrite unless asked", async () => {
    await put("src/routes/Hero.svelte", "existing");
    await writeFrame(root, undefined, { id: "landing/hero", source: "new" });
    await expect(promoteFrame(root, undefined, { id: "landing/hero", to: "src/routes/Hero.svelte" })).rejects.toMatchObject({ code: "exists" });
    expect(await readFile(join(root, "src/routes/Hero.svelte"), "utf8")).toBe("existing");
    expect((await promoteFrame(root, undefined, { id: "landing/hero", to: "src/routes/Hero.svelte", overwrite: true })).overwritten).toBe(true);
    expect(await readFile(join(root, "src/routes/Hero.svelte"), "utf8")).toBe("new");
  });

  it("refuses targets outside the project, in protected folders, of the wrong type, or back in the frames directory", async () => {
    await writeFrame(root, undefined, { id: "landing/hero", source: "x" });
    const promote = (to: string) => promoteFrame(root, undefined, { id: "landing/hero", to });
    await expect(promote("../outside.svelte")).rejects.toMatchObject({ code: "invalid_path" });
    await expect(promote(join(outside, "x.svelte"))).rejects.toMatchObject({ code: "invalid_path" });
    await expect(promote(".designplane/x.svelte")).rejects.toMatchObject({ code: "invalid_path" });
    await expect(promote("node_modules/x.svelte")).rejects.toMatchObject({ code: "invalid_path" });
    await expect(promote("src/design/other/x.svelte")).rejects.toMatchObject({ code: "invalid_path" });
    await expect(promote("src/routes/x.tsx")).rejects.toMatchObject({ code: "invalid_request" });
    await symlink(outside, join(root, "src/linked"));
    await expect(promote("src/linked/x.svelte")).rejects.toMatchObject({ code: "invalid_path" });
    await expect(promoteFrame(root, undefined, { id: "landing/none", to: "src/x.svelte" })).rejects.toMatchObject({ code: "not_found" });
    expect((await discoverFrames(root)).map((frame) => frame.id)).toEqual(["landing/hero"]);
  });
});

describe("a promote target that links back into the frames directory", () => {
  it("is refused, and the frame stays", async () => {
    await writeFrame(root, undefined, { id: "landing/hero", source: "only copy" });
    await symlink(join(root, "src/design"), join(root, "src/alias"));
    await expect(promoteFrame(root, undefined, { id: "landing/hero", to: "src/alias/landing/hero.frame.svelte", overwrite: true })).rejects.toMatchObject({ code: "invalid_path" });
    expect(await readFile(join(root, "src/design/landing/hero.frame.svelte"), "utf8")).toBe("only copy");
  });
});

describe("checkProject", () => {
  it("passes a clean project", async () => {
    await put("src/design/landing/hero.frame.svelte", `<Variants slot="hero" variants={{ calm: Calm }} />`);
    await put("src/routes/+page.svelte", `<script>import Hero from "$lib/Hero.svelte";</script>`);
    expect(await checkProject(root)).toEqual({ ok: true, problems: [] });
  });

  it("finds Variants slots written in Svelte and JSX", () => {
    const slots = findVariantsSlots(`
      <Variants slot="hero" variants={{ calm: CalmHero, bold: BoldHero }} default="calm" />
      <Variants slot="pricing" variants={{ table: { snippet: table }, "cards": () => <b>{">"}</b> }} />
      <Variants slot='single' variants={{ only: Only }} />
      <Variants slot="dynamic" variants={all} />
      <VariantsList variants={{ a: 1, b: 2 }} />
    `);
    expect(slots.map((slot) => [slot.slot, slot.variants])).toEqual([
      ["hero", ["calm", "bold"]], ["pricing", ["table", "cards"]], ["single", ["only"]], ["dynamic", null],
    ]);
  });

  it("counts a slot as open when its variants cannot be read for certain", () => {
    const slots = findVariantsSlots(`
      <Variants slot="text" variants={{ a: <p>Don't wait</p>, b: <p>Can't wait</p> }} />
      <Variants slot="short" {variants} />
      <Variants slot="spread" {...hero} />
    `);
    expect(slots.map((slot) => [slot.slot, slot.variants])).toEqual([["text", null], ["short", null], ["spread", null]]);
  });

  it("reports every kind of problem with its file", async () => {
    await put("src/design/landing/hero.frame.svelte", `<script>import { page } from "$app/state";</script>\n<Variants slot="hero" variants={{ calm: A, bold: B }} />`);
    await put("src/design/landing/Bad.frame.svelte");
    await put("src/design/designplane.json", JSON.stringify({ schemaVersion: 99 }));
    await put("src/routes/+page.svelte", `<script>import Hero from "../design/landing/hero.frame.svelte";</script>\n<Variants slot="cta" variants={choices} />`);
    await put("src/lib/thing.ts", `import x from "$lib/../design/landing/hero.frame.svelte";`);
    const result = await checkProject(root);
    expect(result.ok).toBe(false);
    const codes = result.problems.map((problem) => `${problem.code}:${problem.filePath}`).sort();
    expect(codes).toEqual([
      "frame_imported_by_app:src/lib/thing.ts",
      "frame_imported_by_app:src/routes/+page.svelte",
      "frame_only_import:src/design/landing/hero.frame.svelte",
      "invalid_frame_name:src/design/landing/Bad.frame.svelte",
      "layout_invalid:src/design/designplane.json",
      "open_variants:src/design/landing/hero.frame.svelte",
      "open_variants:src/routes/+page.svelte",
    ]);
    expect(result.problems.find((problem) => problem.code === "open_variants")?.message).toContain("calm, bold");
  });

  it("scans a frames directory outside src", async () => {
    await put("design/landing/hero.frame.tsx", `export default () => <Variants slot="a" variants={{ x: X, y: Y }} />;`);
    const result = await checkProject(root, "design");
    expect(result.problems.map((problem) => problem.code)).toEqual(["open_variants"]);
  });
});
