import { svelte } from "@sveltejs/vite-plugin-svelte";
import { svelteTesting } from "@testing-library/svelte/vite";
import { defineConfig } from "vitest/config";

// `diffpanel serve` serves index.html for the review, item and schema routes, and files under /assets only.
export default defineConfig({
  plugins: [svelte(), svelteTesting()],
  base: "/",
  build: {
    assetsDir: "assets",
    // The daemon's content security policy allows only same-origin files, so nothing may be inlined.
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
  },
  test: { environment: "jsdom", include: ["src/**/*.test.ts"] },
});
