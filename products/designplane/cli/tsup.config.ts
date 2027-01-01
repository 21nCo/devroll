import { defineConfig } from "tsup";

// Workspace packages are bundled into the CLI so the published package installs on its own.
const core = /^@designplane\/core(\/|$)/;
const shared = /^@devroll\/(local-daemon|iteration|tools)(\/|$)/;
export default defineConfig({
  entry: { daemon: "src/daemon/index.ts", cli: "src/cli.ts" },
  format: ["esm"],
  // Only the daemon entry is imported by other packages. Its declarations are built from core's sources, so the
  // whole graph is inlined.
  dts: {
    entry: { daemon: "src/daemon/index.ts" },
    resolve: [core],
    compilerOptions: {
      rootDir: "..",
      paths: { "@designplane/core": ["../core/src/index.ts"], "@designplane/core/node": ["../core/src/node.ts"] },
    },
  },
  sourcemap: true,
  clean: true,
  noExternal: [core, shared],
  // Loaded on demand: the lock SDK by the daemon, the browser driver only when a screenshot is asked for.
  external: ["@devfn/ports", "playwright-core"],
});
