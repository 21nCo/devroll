import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const root = fileURLToPath(new URL(".", import.meta.url));
const modules = ["cli", "compose", "config", "core", "ports", "processes", "proxy", "testing"] as const;
type Module = typeof modules[number];

const isolatedProxyPorts = new Set<Module>(["cli", "core", "ports", "proxy", "testing"]);
const supervisorOff = new Set<Module>(["cli", "core", "proxy", "testing"]);

function project(module: Module, include = `test/${module}/**/*.test.ts`, groupOrder = 0) {
  return {
    root,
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
