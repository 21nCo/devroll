import { designplane } from "@designplane/vite";
import { iterbar } from "@iterbar/vite";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// iterbar() stamps elements with their source location and shows the bar; designplane() serves each frame under
// src/design as a page of its own. Both work in `vite dev` only, so a build contains neither.
export default defineConfig({
  plugins: [tailwindcss(), react(), iterbar(), designplane()],
});
