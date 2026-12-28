import { fileURLToPath } from "node:url";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { build, type Plugin } from "vite";

const ID = "virtual:screenshot-viewer";
const TABS = "@uifn/components-svelte/tabs";

/** Gives the export renderer the viewer script (viewer.ts) as text: a browser build of the app's own components. */
export function screenshotViewer(): Plugin {
  let script: Promise<string> | undefined;
  return {
    name: "diffpanel:screenshot-viewer",
    resolveId: (id) => id === ID ? `\0${ID}` : undefined,
    async load(id) {
      if (id !== `\0${ID}`) return undefined;
      return `export default ${JSON.stringify(await (script ??= bundle()))};`;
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

async function bundle(): Promise<string> {
  const result = await build({
    configFile: false,
    logLevel: "warn",
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: [withoutTabs, svelte({ configFile: false, compilerOptions: { css: "injected", dev: false } })],
    build: {
      write: false,
      copyPublicDir: false,
      minify: "esbuild",
      lib: { entry: fileURLToPath(new URL("./viewer.ts", import.meta.url)), formats: ["iife"], name: "diffpanelScreenshots" },
    },
  });
  const [output] = Array.isArray(result) ? result : [result];
  if (!output || !("output" in output) || output.output.length !== 1) throw new Error("The screenshot viewer must build to one script.");
  // Inside a page, these would end the script element or change how the rest of it is read.
  return output.output[0].code.replace(/<(?=\/?script|!--)/gi, "\\x3c");
}
