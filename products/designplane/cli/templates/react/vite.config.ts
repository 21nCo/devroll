import { designplane } from "@designplane/vite";
import { iterbar } from "@iterbar/vite";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [tailwindcss(), react(), iterbar(), designplane()],
});
