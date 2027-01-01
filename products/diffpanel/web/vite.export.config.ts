import { svelte } from "@sveltejs/vite-plugin-svelte";
import { defineConfig } from "vite";
import { screenshotViewer } from "./src/export/screenshots/bundle";
import { light } from "./src/theme/tokens";

// The server-side build of the HTML export (src/export/render.ts): one self-contained module for Node, with Svelte's
// server runtime bundled in and each component's styles injected into the rendered page. Runs after the app's own
// build, which empties dist/ first.
export default defineConfig({
  plugins: [svelte({ compilerOptions: { css: "injected" } }), screenshotViewer()],
  // Read here, so the CSS parser stays out of the renderer.
  define: { APP_FONT: JSON.stringify(light["--dp-font"]) },
  ssr: { noExternal: true },
  build: {
    ssr: "src/export/render.ts",
    outDir: "dist/export",
    emptyOutDir: true,
    // public/ belongs to the app only.
    copyPublicDir: false,
    target: "node22",
    rollupOptions: {
      output: { entryFileNames: "render.js" },
      // Zod's bundler hints sit where Rollup cannot read them; it drops them, and the output is the same.
      onwarn(warning, warn) {
        if (warning.code !== "INVALID_ANNOTATION") warn(warning);
      },
    },
  },
});
