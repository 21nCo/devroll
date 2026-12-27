import { copyFile, mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { uifnTokens } from "./scripts/uifn-tokens.mjs";

const watch = process.argv.includes("--watch");
const shared = {
  bundle: true,
  sourcemap: true,
  minify: false,
  logLevel: "info",
};

const extension = {
  ...shared,
  entryPoints: ["src/extension.ts"],
  outfile: "dist/extension.js",
  format: "cjs",
  platform: "node",
  target: "node20",
  external: ["vscode"],
  // Only the path helper: the package's entry also loads a native database and a wasm codec, which the extension does not
  // ship. Importing anything else from it at runtime fails the build.
  alias: { "@diffpanel/storage": fileURLToPath(new URL("../storage/src/paths.ts", import.meta.url)) },
};

// Read and compare screenshots with the library's own code. The bundles are CommonJS, where a module's address is its
// file name.
const screenshotWorkers = {
  ...shared,
  entryPoints: ["src/read-worker.ts", "src/compare-worker.ts"],
  outdir: "dist",
  format: "cjs",
  platform: "node",
  target: "node20",
  define: { "import.meta.url": "__filename" },
};

const webview = {
  ...shared,
  entryPoints: ["src/webview/index.tsx"],
  outfile: "dist/webview.js",
  format: "iife",
  platform: "browser",
  target: "es2022",
  plugins: [uifnTokens],
};

const diagramEditor = { ...webview, entryPoints: ["src/webview/diagram-editor.tsx"], outfile: "dist/diagram-editor.js" };

// The bundled WebP codec reads its wasm file from the folder of the bundle.
await mkdir("dist", { recursive: true });
await copyFile(join(dirname(createRequire(import.meta.url).resolve("@cwasm/webp")), "webp.wasm"), "dist/webp.wasm");

if (watch) {
  const contexts = await Promise.all([esbuild.context(extension), esbuild.context(screenshotWorkers), esbuild.context(webview), esbuild.context(diagramEditor)]);
  await Promise.all(contexts.map((context) => context.watch()));
  console.log("Watching Diffpanel extension and webview...");
} else {
  await Promise.all([esbuild.build(extension), esbuild.build(screenshotWorkers), esbuild.build(webview), esbuild.build(diagramEditor)]);
}
