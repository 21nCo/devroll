import { fileURLToPath } from "node:url";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { build, type InlineConfig, type Plugin } from "vite";

const TABS = "@uifn/components-svelte/tabs";

/** Each script the export renderer carries as text, by the module that gives it. */
const SCRIPTS: Record<string, () => Promise<string>> = {
  "virtual:screenshot-viewer": viewerScript,
  "virtual:encode-worker": encodeWorkerScript,
};

/**
 * Gives the export renderer its two scripts as text: the viewer (viewer.ts), a browser build of the app's own
 * components, and the thread that encodes the images (encode-worker.ts).
 */
export function screenshotViewer(): Plugin {
  const built = new Map<string, Promise<string>>();
  return {
    name: "diffpanel:screenshot-viewer",
    resolveId: (id) => id in SCRIPTS ? `\0${id}` : undefined,
    async load(id) {
      const name = id.slice(1);
      if (!id.startsWith("\0") || !(name in SCRIPTS)) return undefined;
      const script = built.get(name) ?? SCRIPTS[name]!();
      built.set(name, script);
      return `export default ${JSON.stringify(await script)};`;
    },
  };
}

/** An export moves between its views with the filmstrip only, so its viewer leaves the app's tabs package out. */
const withoutTabs: Plugin = {
  name: "diffpanel:without-tabs",
  enforce: "pre",
  resolveId: (id) => id === TABS ? `\0${TABS}` : undefined,
  load: (id) => id === `\0${TABS}` ? "export const Tabs = {};" : undefined,
};

const entry = (name: string) => fileURLToPath(new URL(name, import.meta.url));

async function viewerScript(): Promise<string> {
  const code = await bundle({
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: [withoutTabs, svelte({ configFile: false, compilerOptions: { css: "injected", dev: false } })],
    build: { minify: "esbuild", lib: { entry: entry("./viewer.ts"), formats: ["iife"], name: "diffpanelScreenshots" } },
  });
  // Inside a page, these would end the script element or change how the rest of it is read.
  return code.replace(/<(?=\/?script|!--)/gi, "\\x3c");
}

/** A CommonJS script, because `new Worker(text, { eval: true })` runs one. */
function encodeWorkerScript(): Promise<string> {
  return bundle({
    // The encoder reads its module's address and sets one when there is none. A CommonJS script has none.
    define: { "import.meta.url": "globalThis.encoderAddress" },
    ssr: { noExternal: true },
    build: { ssr: entry("./encode-worker.ts"), target: "node22", minify: "esbuild", rollupOptions: { output: { format: "cjs" } } },
  });
}

async function bundle({ build: options, ...config }: InlineConfig): Promise<string> {
  const result = await build({ configFile: false, logLevel: "warn", ...config, build: { write: false, copyPublicDir: false, ...options } });
  const [output] = Array.isArray(result) ? result : [result];
  if (!output || !("output" in output) || output.output.length !== 1) throw new Error("A script of the export must build to one file.");
  return output.output[0].code;
}
