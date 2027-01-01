import { designplane } from "@designplane/vite";
import { iterbar } from "@iterbar/vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [tailwindcss(), svelte(), iterbar(), designplane()],
});
