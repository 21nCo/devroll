import { defineConfig } from "tsup";

export default defineConfig({
  // `.` is the protocol alone and stays safe to load in a browser; `./server` is the only Node entry.
  entry: {
    index: "src/index.ts",
    "server/index": "src/server/index.ts",
    "client/index": "src/client/index.ts",
    "ui/index": "src/ui/index.ts",
  },
  format: ["esm"],
  dts: true,
  sourcemap: true,
  clean: true,
});
