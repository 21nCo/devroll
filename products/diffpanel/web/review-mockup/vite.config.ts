import { svelte } from "@sveltejs/vite-plugin-svelte";
import { iterbar } from "@iterbar/vite";
import { defineConfig } from "vite";

// Design mockup only: `vite dev` mounts the Iterbar bar and starts its daemon for this folder.
export default defineConfig({
  plugins: [svelte(), iterbar()],
  server: { strictPort: true },
});
