import { iterbar } from "@iterbar/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// In vite dev, iterbar() adds a Babel plugin to @vitejs/plugin-react that stamps each element with its source location.
// Its `controls` option gives the bar's Dev sheet the project's presets, group order and shortcut; the controls
// themselves are registered in src/dev-controls.ts.
export default defineConfig({
  plugins: [
    react(),
    iterbar({
      controls: {
        presets: [
          {
            id: "team-offline",
            label: "Team plan, offline",
            steps: [{ control: "session.plan", input: "team" }, { control: "network.offline", input: true }],
          },
        ],
        groups: ["Session", "Network"],
        shortcut: "Mod+Shift+D",
      },
    }),
  ],
});
