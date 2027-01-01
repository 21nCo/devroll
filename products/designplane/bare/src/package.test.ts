import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as core from "@designplane/core";
import { describe, expect, it } from "vitest";
import { LAUNCHER } from "./launcher.js";

const read = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8")) as {
  version: string;
  bin?: Record<string, string>;
  exports?: Record<string, unknown>;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
};
const manifest = read("../package.json");

describe("the designplane package", () => {
  it("exports @designplane/core as its root entry", async () => {
    // The built entry (the build runs before the tests), as a URL TypeScript does not resolve.
    const bare = (await import(new URL("../dist/index.js", import.meta.url).href)) as Record<string, unknown>;
    expect(Object.keys(bare).sort()).toEqual(Object.keys(core).sort());
    expect(bare.designplaneEndpoints).toBe(core.designplaneEndpoints);
  });

  it("installs only the contracts: the CLI is an optional peer at the same version", () => {
    expect(Object.keys(manifest.exports ?? {}).sort()).toEqual([".", "./package.json"]);
    expect(manifest.bin).toEqual({ designplane: "./bin/designplane.mjs" });
    expect(manifest.dependencies).toEqual({ "@designplane/core": "workspace:*" });
    expect(manifest.peerDependencies).toEqual({ "@designplane/cli": "workspace:^" });
    expect(manifest.peerDependenciesMeta).toEqual({ "@designplane/cli": { optional: true } });
    expect(read("../../core/package.json").version).toBe(manifest.version);
    expect(read("../../cli/package.json").version).toBe(manifest.version);
    expect(read("../../cli/package.json").bin).toEqual({ designplane: "./dist/cli.js" });
  });

  it("launches @designplane/cli's designplane command with the variables the CLI reads", () => {
    expect(LAUNCHER).toEqual({
      cliPackage: "@designplane/cli", cliBin: "designplane",
    });
  });

  it("runs the workspace CLI from this checkout", () => {
    const env = { ...process.env };
    // pnpm's command shims set NODE_PATH to its store; the CLI must be found without it.
    delete env.NODE_PATH;
    const result = spawnSync(process.execPath, [fileURLToPath(new URL("../bin/designplane.mjs", import.meta.url)), "--version"], {
      encoding: "utf8", cwd: fileURLToPath(new URL("..", import.meta.url)), env,
    });
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe(manifest.version);
  });
});
