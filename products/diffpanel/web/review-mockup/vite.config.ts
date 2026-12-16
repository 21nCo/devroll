import { createHash } from "node:crypto";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { iterbar } from "@iterbar/vite";
import { defineConfig } from "vite";

// Design mockup only: `vite dev` mounts the Iterbar bar and starts its daemon for this folder.
//
// Under `devfn up` the port is leased by DevFn (PORT) and the page is served at the route
// `diffpanel-review-mockup-o-<owner>.localhost`, where <owner> is the first 20 hex characters of
// the SHA-256 of DEVFN_INSTANCE_ID. Without DevFn the server keeps the fixed :5185 start.
const port = Number(process.env.PORT) || 5185;
const instance = process.env.DEVFN_INSTANCE_ID;
const routeHost = instance
  ? `diffpanel-review-mockup-o-${createHash("sha256").update(instance).digest("hex").slice(0, 20)}.localhost`
  : undefined;

export default defineConfig({
  plugins: [svelte(), iterbar({ origins: routeHost ? [`https://${routeHost}`] : [] })],
  server: {
    port,
    strictPort: true,
    allowedHosts: routeHost ? [routeHost] : [],
  },
});
