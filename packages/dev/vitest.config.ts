import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { defineConfig } from "vitest/config";

const root = fileURLToPath(new URL(".", import.meta.url));

/** Source under test starts its child scripts from the build: Node cannot run them from TypeScript. */
const builtChildScripts = {
  name: "built-child-scripts",
  enforce: "pre" as const,
  transform(code: string, id: string) {
    const file = path.relative(path.join(root, "src"), path.normalize(id.split("?")[0]!));
    if (file.startsWith("..") || path.isAbsolute(file)) return;
    const built = pathToFileURL(path.join(root, "dist", path.dirname(file), path.sep)).href;
    const result = code.replace(/new URL\("\.\/([\w-]+\.js)", import\.meta\.url\)/g, (_match, script: string) => `new URL(${JSON.stringify(built + script)})`);
    return result === code ? undefined : { code: result, map: null };
  },
};
const modules = ["cli", "compose", "config", "core", "ports", "processes", "proxy", "remote", "testing"] as const;
type Module = typeof modules[number];

const isolatedProxyPorts = new Set<Module>(["cli", "core", "ports", "proxy", "testing"]);
const supervisorOff = new Set<Module>(["cli", "core", "proxy", "testing"]);

function project(module: Module, include = `test/${module}/**/*.test.ts`, groupOrder = 0) {
  return {
    root,
    plugins: [builtChildScripts],
    test: {
      name: groupOrder ? `${module}:${include.slice(`test/${module}/`.length)}` : module,
      environment: "node" as const,
      include: [include],
      env: {
        ...(isolatedProxyPorts.has(module) ? { DEVFN_FORWARD_ANCHOR_FILE: "/nonexistent/devfn-forward-anchor" } : {}),
        ...(supervisorOff.has(module) ? { DEVFN_PROXY_SUPERVISOR: "off" } : {}),
      },
      setupFiles: [
        ...(isolatedProxyPorts.has(module) ? ["./test-support/proxy-ports.setup.mjs"] : []),
        `./test/${module}/leak-guard.setup.ts`,
      ],
      sequence: { groupOrder },
    },
  };
}

export default defineConfig({
  root,
  test: {
    globalSetup: ["./test-support/leak-guard.mjs", "./test-support/occupy-default-proxy-ports.mjs"],
    projects: modules.flatMap((module) => {
      if (module !== "core" || process.env.DEVFN_REAL_PROXY !== "1") return [project(module)];
      // Real Caddy fixtures share a public origin port. Separate groups serialize
      // core files while keeping a fresh, isolated fork for every file.
      const files = readdirSync(new URL("./test/core", import.meta.url), { recursive: true })
        .filter((file) => file.endsWith(".test.ts"))
        .sort();
      return files.map((file, index) => project(module, `test/core/${file.replaceAll("\\", "/")}`, index + 1));
    }),
  },
});
