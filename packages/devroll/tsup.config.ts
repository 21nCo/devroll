import { defineConfig } from "tsup";

export default defineConfig({
  entry: { index: "src/index.ts", launcher: "src/launcher.ts" },
  format: ["esm"],
  dts: { entry: "src/index.ts", resolve: ["@devroll/cli/catalog"] },
  noExternal: ["@devroll/cli/catalog", "@devroll/front-door-launcher"],
  clean: true,
  sourcemap: true,
});
