import { defineConfig } from "tsup";

// Workspace dependencies are bundled into the CLI so the published package installs on its own.
const core = /^@iterbar\/core(\/|$)/;
export default defineConfig({
  entry: { store: "src/store/index.ts", daemon: "src/daemon/index.ts", cli: "src/cli.ts" },
  format: ["esm"],
  // Declarations are built from core's sources, so the whole graph is inlined: core's built declarations share a
  // chunk file that would not be in this package.
  dts: {
    resolve: [core],
    compilerOptions: {
      rootDir: "..",
      paths: { "@iterbar/core": ["../core/src/index.ts"], "@iterbar/core/node": ["../core/src/node.ts"] },
    },
  },
  sourcemap: true,
  clean: true,
  noExternal: [core, /^@devroll\/(local-daemon|iteration)(\/|$)/],
  // The CLI uses its store lock. Leave the standalone SDK import to tree shaking.
  external: ["@devroll/dev/ports"],
});
