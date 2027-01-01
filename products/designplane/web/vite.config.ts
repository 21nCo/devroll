import { designplaneEndpoints, projectsEndpoints } from "@designplane/core";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import tailwindcss from "@tailwindcss/vite";
import { svelteTesting } from "@testing-library/svelte/vite";
import type { ProxyOptions } from "vite";
import { defineConfig } from "vitest/config";

const ITERATION_PREFIX = "/iteration";

/**
 * For working on the app itself: `VITE_DESIGNPLANE_DAEMON=http://127.0.0.1:<port> vite` sends the daemon's routes
 * and its event socket to a running daemon. The daemon serves the built app itself, so a build has no proxy.
 */
function daemonProxy(target: string | undefined): Record<string, ProxyOptions> | undefined {
  if (!target) return undefined;
  const httpPaths = new Set<string>([ITERATION_PREFIX]);
  for (const { path } of [...Object.values(designplaneEndpoints), ...Object.values(projectsEndpoints)]) {
    if (path !== designplaneEndpoints.events.path) httpPaths.add(path);
  }
  const proxy: Record<string, ProxyOptions> = {};
  for (const path of httpPaths) proxy[path] = { target, changeOrigin: true };
  proxy[designplaneEndpoints.events.path] = { target, changeOrigin: true, ws: true };
  return proxy;
}

const testing = process.env.VITEST !== undefined;

// The daemon serves index.html at `/` and files under /assets only.
export default defineConfig({
  // Tests never read the compiled stylesheet, so they skip Tailwind.
  plugins: [svelte(), ...(testing ? [svelteTesting()] : [tailwindcss()])],
  base: "/",
  build: {
    assetsDir: "assets",
    // The daemon's content security policy allows only same-origin files, so nothing may be inlined.
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
  },
  server: { proxy: daemonProxy(process.env.VITE_DESIGNPLANE_DAEMON) },
  test: { environment: "jsdom", include: ["src/**/*.test.ts"] },
});
