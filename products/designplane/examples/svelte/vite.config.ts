import { designplane } from "@designplane/vite";
import { iterbar } from "@iterbar/vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";

// iterbar() stamps elements with their source location and shows the bar; designplane() serves each frame under
// src/design as a page of its own. Both work in `vite dev` only, so a build contains neither.
export default defineConfig({
  plugins: [tailwindcss(), svelte(), iterbar(), designplane()],
});
