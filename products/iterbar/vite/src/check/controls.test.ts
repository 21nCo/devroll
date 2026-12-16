import { cp, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build, createServer, type InlineConfig, type Rollup } from "vite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { iterbar } from "../index.js";
import { DEV_CONTROLS_REGISTRY_MARKER, findDevControls } from "./controls.js";
import { fixtureRoot, writeFixture } from "./fixture.test-support.js";
import { runCheck } from "./index.js";

// Each fixture is a small app in a temporary folder that resolves this package's `@iterbar/controls` (its built `dist`).
// Every handler carries its own marker string, which a production build must not contain.

vi.setConfig({ testTimeout: 90_000 });

const HANDLER_MARKERS = ["HANDLER_ACTION_7f3a", "HANDLER_SELECT_7f3a", "HANDLER_TOGGLE_7f3a", "HANDLER_VALUE_7f3a"];

/**
 * Registers one control of each kind, at the top level and inside a function, keeping the unregister functions alive.
 * It uses no DOM, so a worker or a server build can run it too.
 */
const CONTROLS_MODULE = `import { registerDevControl } from "@iterbar/controls";

const off = registerDevControl({ id: "inbox.add", label: "Add", kind: "action" }, () => {
  console.log("${HANDLER_MARKERS[0]}");
});
import.meta.hot?.dispose(off);

export function setup() {
  return [
    registerDevControl(
      { id: "session.role", label: "Role", kind: "select", options: [{ id: "owner", label: "Owner" }, { id: "viewer", label: "Viewer" }] },
      (role) => { globalThis.role = "${HANDLER_MARKERS[1]}" + role; },
    ),
    registerDevControl({ id: "network.offline", label: "Offline", kind: "toggle" }, (on) => { globalThis.mode = "${HANDLER_MARKERS[2]}" + on; }),
  ];
}
globalThis.addEventListener?.("pagehide", () => setup().forEach((unregister) => unregister()));
globalThis.keep = registerDevControl({ id: "inbox.count", label: "Count", kind: "value" }, (emit) => { emit("${HANDLER_MARKERS[3]}"); });
`;

const CONTROLS_APP = `${CONTROLS_MODULE}document.body.textContent = "app";\n`;

const BUILD: InlineConfig["build"] = { write: false };

let root: string;

beforeEach(async () => {
  root = await fixtureRoot("iterbar-controls-");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

async function app(main: string): Promise<void> {
  await writeFixture(root, {
    "index.html": "<!doctype html><html><body><script type=\"module\" src=\"/src/main.js\"></script></body></html>\n",
    "src/main.js": main,
  });
}

/** The text of every chunk and asset of a `write: false` build. */
async function builtText(config: InlineConfig): Promise<string> {
  const result = await build({ root, configFile: false, logLevel: "silent", ...config, build: { ...BUILD, ...config.build } });
  const outputs = (Array.isArray(result) ? result : [result]) as Rollup.RollupOutput[];
  return outputs.flatMap((output) => output.output).map((file) => file.type === "chunk" ? file.code : String(file.source)).join("\n");
}

/** The real path of the package's development entry, which an import by file path reaches past the package name. */
function developmentEntry(): string {
  // Node's require conditions select the package's `default` target, its development entry.
  return createRequire(join(root, "package.json")).resolve("@iterbar/controls");
}

describe("production builds", () => {
  it("leave out the registry and every handler with iterbar() from @iterbar/vite", async () => {
    await app(CONTROLS_APP);
    const text = await builtText({ plugins: [iterbar()] });
    expect(text).toContain("app");
    expect(text).not.toContain(DEV_CONTROLS_REGISTRY_MARKER);
    for (const marker of HANDLER_MARKERS) expect(text).not.toContain(marker);
  });

  it("leave them out through the production export condition without the plugin", async () => {
    // Vite selects the `production` condition when NODE_ENV is production, as `vite build` sets it outside a test run.
    vi.stubEnv("NODE_ENV", "production");
    await app(CONTROLS_APP);
    const text = await builtText({});
    vi.unstubAllEnvs();
    expect(text).not.toContain(DEV_CONTROLS_REGISTRY_MARKER);
    for (const marker of HANDLER_MARKERS) expect(text).not.toContain(marker);
  });

  it("leave them out with iterbar() whatever the resolve conditions", async () => {
    await app(CONTROLS_APP);
    const text = await builtText({ plugins: [iterbar()], resolve: { conditions: ["module", "browser", "development"] } });
    expect(text).not.toContain(DEV_CONTROLS_REGISTRY_MARKER);
    for (const marker of HANDLER_MARKERS) expect(text).not.toContain(marker);
  });
});

describe("production builds with iterbar() also", () => {
  it("leave them out of a worker, whatever the resolve conditions", async () => {
    await app(`new Worker(new URL("./worker.js", import.meta.url), { type: "module" });\ndocument.body.textContent = "app";\n`);
    await writeFixture(root, { "src/worker.js": CONTROLS_MODULE });
    const text = await builtText({ plugins: [iterbar()], resolve: { conditions: ["module", "browser", "development"] } });
    expect(text).toMatch(/new Worker/);
    expect(text).not.toContain(DEV_CONTROLS_REGISTRY_MARKER);
    for (const marker of HANDLER_MARKERS) expect(text).not.toContain(marker);
  });

  it("leave them out of a server build, which bundles the package", async () => {
    // A copy installed in the app's own node_modules, which a server build leaves external by default (a linked
    // workspace package it would bundle anyway). The app needs nothing else from node_modules.
    const installed = join(createRequire(join(root, "package.json")).resolve("@iterbar/controls"), "..", "..");
    await rm(join(root, "node_modules"));
    await cp(join(installed, "package.json"), join(root, "node_modules/@iterbar/controls/package.json"));
    await cp(join(installed, "dist"), join(root, "node_modules/@iterbar/controls/dist"), { recursive: true });
    await writeFixture(root, { "src/server.js": `${CONTROLS_MODULE}export const ok = setup;\n` });
    // `noExternal: false` is outside Vite's types but accepted from a JavaScript config.
    for (const ssr of [{}, { noExternal: false } as unknown as InlineConfig["ssr"], { external: ["@iterbar/controls"] }]) {
      const text = await builtText({ plugins: [iterbar()], ssr, build: { ssr: "src/server.js" } });
      expect(text).toContain("ok");
      expect(text).not.toContain("@iterbar/controls");
      expect(text).not.toContain(DEV_CONTROLS_REGISTRY_MARKER);
      for (const marker of HANDLER_MARKERS) expect(text).not.toContain(marker);
    }
  });

  it("build with an older @iterbar/controls that has no production module, which the check then fails", async () => {
    await writeFixture(root, {
      "src/node_modules/@iterbar/controls/package.json": JSON.stringify({ name: "@iterbar/controls", version: "0.0.1", type: "module", exports: { ".": "./index.js" } }),
      "src/node_modules/@iterbar/controls/index.js": `export function registerDevControl() { return globalThis[Symbol.for("${DEV_CONTROLS_REGISTRY_MARKER}")]; }\n`,
    });
    await app(`import { registerDevControl } from "@iterbar/controls";\nwindow.off = registerDevControl({ id: "a", label: "A", kind: "action" }, () => {});\n`);
    const result = await runCheck({ root, configFile: false, inlineConfig: { logLevel: "silent", plugins: [iterbar()], build: BUILD } });
    expect(result.error).toBeNull();
    expect(result.controls).toEqual([expect.objectContaining({ reason: "registry", build: "the client build" })]);
    expect(result.passed).toBe(false);
  });
});

describe("iterbar check", () => {
  it("fails while a chunk imports @iterbar/controls at runtime", async () => {
    await app(CONTROLS_APP);
    const result = await runCheck({
      root, configFile: false,
      inlineConfig: { logLevel: "silent", plugins: [iterbar()], build: { ...BUILD, rollupOptions: { external: ["@iterbar/controls"] } } },
    });
    expect(result.passed).toBe(false);
    expect(result.controls).toEqual([expect.objectContaining({ reason: "external", build: "the client build" })]);
    expect(result.report).toContain("it imports @iterbar/controls at runtime");
    const production = await runCheck({
      root, configFile: false,
      inlineConfig: { logLevel: "silent", plugins: [iterbar()], build: { ...BUILD, rollupOptions: { external: [/^@iterbar\/controls/] } } },
    });
    expect(production.passed).toBe(false);
  });

  it("passes on a production build of an app with dev controls", async () => {
    await app(CONTROLS_APP);
    const result = await runCheck({ root, configFile: false, inlineConfig: { logLevel: "silent", plugins: [iterbar()], build: BUILD } });
    expect(result.error).toBeNull();
    expect(result.controls).toEqual([]);
    expect(result.passed).toBe(true);
  });

  it("fails, naming the file, when an import bypasses the production module", async () => {
    await app(`import { registerDevControl } from "controls-by-path";
registerDevControl({ id: "inbox.add", label: "Add", kind: "action" }, () => console.log("${HANDLER_MARKERS[0]}"));
`);
    const entry = await realpath(developmentEntry());
    const result = await runCheck({
      root, configFile: false,
      inlineConfig: { logLevel: "silent", plugins: [iterbar()], resolve: { alias: { "controls-by-path": entry } }, build: BUILD },
    });
    expect(result.passed).toBe(false);
    expect(result.error).toBeNull();
    expect(result.controls).toEqual([expect.objectContaining({ build: "the client build", reason: "registry", file: expect.stringMatching(/^assets\/index-[\w-]+\.js$/) })]);
    expect(result.report).toMatch(/^iterbar check failed: 1 output file still carries Iterbar dev controls:\n {2}assets\/index-[\w-]+\.js \(the client build\): it contains the Iterbar dev controls registry\n/);
  });

  it("matches the marker the registry carries", async () => {
    expect(developmentEntry()).toMatch(/[\\/]dist[\\/]index\.js$/);
    const controls = await import(pathToFileURL(developmentEntry()).href) as typeof import("@iterbar/controls");
    expect(Object.prototype.toString.call(controls.createDevControlsRegistry())).toBe(`[object ${DEV_CONTROLS_REGISTRY_MARKER}]`);
  });
});

describe("vite dev", () => {
  it("still resolves @iterbar/controls to the registry, with NODE_ENV production too", async () => {
    vi.stubEnv("NODE_ENV", "production");
    await app(CONTROLS_APP);
    const server = await createServer({ root, configFile: false, logLevel: "silent", plugins: [iterbar()], server: { middlewareMode: true, ws: false } });
    try {
      const resolved = await server.environments.client.pluginContainer.resolveId("@iterbar/controls", join(root, "src/main.js"));
      expect(resolved?.id).toMatch(/[\\/]controls[\\/]dist[\\/]index\.js$/);
      const transformed = await server.environments.client.transformRequest("/src/main.js");
      expect(transformed?.code).toContain(HANDLER_MARKERS[0]);
    } finally {
      await server.close();
    }
  });
});

describe("findDevControls", () => {
  it("reports each file with the marker or unreadable content once per build", () => {
    const marked = new TextEncoder().encode(`x ${DEV_CONTROLS_REGISTRY_MARKER} y`);
    const found = findDevControls([
      {
        label: "the client build",
        output: [
          { type: "chunk", fileName: "assets/clean.js", code: "console.log(1)" },
          { type: "chunk", fileName: "assets/index.js", code: `const k = "${DEV_CONTROLS_REGISTRY_MARKER}";` },
          { type: "chunk", fileName: "assets/index.js", code: `const k = "${DEV_CONTROLS_REGISTRY_MARKER}";` },
          { type: "asset", fileName: "assets/index.js.map", source: marked },
          { type: "asset", fileName: "logo.svg", source: "<svg/>" },
          { type: "chunk", fileName: "assets/opaque.js" },
          { type: "chunk", fileName: "assets/external.js", code: "", imports: ["@iterbar/controls"] },
          { type: "chunk", fileName: "assets/stripped.js", code: "", imports: ["@iterbar/controls/production"] },
          { type: "chunk", fileName: "assets/node_modules/@iterbar/controls/dist/chunk.js", code: "" },
          { type: "chunk", fileName: "assets/internal.js", code: "", imports: ["assets/node_modules/@iterbar/controls/dist/chunk.js"] },
        ],
      },
      { label: "the ssr build", output: [{ type: "chunk", fileName: "assets/index.js", code: DEV_CONTROLS_REGISTRY_MARKER }] },
    ]);
    expect(found).toEqual([
      { file: "assets/index.js", build: "the client build", reason: "registry" },
      { file: "assets/index.js.map", build: "the client build", reason: "registry" },
      { file: "assets/opaque.js", build: "the client build", reason: "unreadable" },
      { file: "assets/external.js", build: "the client build", reason: "external" },
      { file: "assets/stripped.js", build: "the client build", reason: "external" },
      { file: "assets/index.js", build: "the ssr build", reason: "registry" },
    ]);
  });
});
