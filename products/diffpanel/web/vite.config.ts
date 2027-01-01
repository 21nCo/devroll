import { svelte } from "@sveltejs/vite-plugin-svelte";
import { svelteTesting } from "@testing-library/svelte/vite";
import { defineConfig } from "vitest/config";
import { screenshotViewer } from "./src/export/screenshots/bundle";
import { light } from "./src/theme/tokens";

const APP_FONT = JSON.stringify(light["--dp-font"]);

// `diffpanel serve` serves index.html for the review, item and schema routes, and files under /assets only.
export default defineConfig({
  plugins: [svelte()],
  base: "/",
  build: {
    assetsDir: "assets",
    // The daemon's content security policy allows only same-origin files, so nothing may be inlined.
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
  },
  test: {
    projects: [
      {
        extends: true,
        // Svelte's browser build and client-compiled components, as in the page.
        plugins: [svelteTesting()],
        define: { APP_FONT },
        test: { name: "client", environment: "jsdom", include: ["src/**/*.test.ts"], exclude: ["src/export/**"] },
      },
      {
        // Server-compiled components in Node.js with their styles injected, as the HTML export renders them.
        plugins: [svelte({ compilerOptions: { css: "injected" } }), screenshotViewer()],
        define: { APP_FONT },
        // The export inlines app.css, which Vitest otherwise hands back empty.
        test: { name: "server", environment: "node", include: ["src/export/**/*.test.ts"], css: { include: /app\.css/ } },
      },
    ],
  },
});
