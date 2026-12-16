import { createHash } from "node:crypto";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { iterbar } from "@iterbar/vite";
import { defineConfig } from "vite";

// Design mockup only: `vite dev` mounts the Iterbar bar and starts its daemon for this folder.
//
// Under `devfn up` the port is leased by DevFn (PORT) and the page is served at the route
// `diffpanel-review-mockup-o-<owner>.localhost`, where <owner> is the first 20 hex characters of
// the SHA-256 of DEVFN_INSTANCE_ID. DevFn's Caddy serves it on :8443 on macOS, or on 443 when that port
// is forwarded, so both origins are registered with Iterbar. Without DevFn the server starts as it always did (the :5185 start passes --port itself).
const instance = process.env.DEVFN_INSTANCE_ID;
// PORT counts only under DevFn, so an inherited PORT never moves the plain start.
const port = instance && process.env.PORT ? Number(process.env.PORT) : undefined;
const routeHost = instance
  ? `diffpanel-review-mockup-o-${createHash("sha256").update(instance).digest("hex").slice(0, 20)}.localhost`
  : undefined;

export default defineConfig({
  plugins: [svelte(), iterbar({ origins: routeHost ? [`https://${routeHost}`, `https://${routeHost}:8443`] : [] })],
  server: {
    ...(port ? { port } : {}),
    strictPort: true,
    allowedHosts: routeHost ? [routeHost] : [],
  },
});
