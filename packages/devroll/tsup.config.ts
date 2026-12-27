import { defineConfig } from "tsup";

export default defineConfig({
  entry: { index: "src/index.ts", launcher: "src/launcher.ts" },
  format: ["esm"],
  // The catalog's types are copied in: the published package installs nothing else.
  dts: { entry: "src/index.ts", compilerOptions: { paths: { "@devroll/cli/catalog": ["../cli/dist/catalog.d.ts"] } } },
  noExternal: ["@devroll/cli/catalog", "@devroll/front-door-launcher"],
  clean: true,
  sourcemap: true,
});
