import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CLI_BIN, CLI_PACKAGE, CWD_ENV, LAUNCHED_ENV } from "./launcher.js";

// The launcher's behaviour is tested in @devroll/front-door-launcher; here, only what this package sets it up with.
describe("the iterbar command", () => {
  it("runs @iterbar/cli's iterbar command, marked with the ITERBAR_LAUNCHER_ variables @iterbar/cli reads", () => {
    expect({ CLI_PACKAGE, CLI_BIN, LAUNCHED_ENV, CWD_ENV }).toEqual({
      CLI_PACKAGE: "@iterbar/cli", CLI_BIN: "iterbar", LAUNCHED_ENV: "ITERBAR_LAUNCHER_VERSION", CWD_ENV: "ITERBAR_LAUNCHER_CWD",
    });
  });

  it("runs the workspace CLI from this checkout, never npm's", async () => {
    // A failing npm-cli.js in npm_execpath (which the launcher prefers) and a failing `npm` first on PATH: a launcher
    // that misses the workspace CLI fails here instead of running a published one, which prints the same help.
    const stub = "npm stub: the launcher tried to fetch @iterbar/cli";
    const npmStubDir = await mkdtemp(join(tmpdir(), "iterbar-npm-stub-"));
    try {
      await writeFile(join(npmStubDir, "npm"), `#!/bin/sh\necho '${stub}' >&2\nexit 97\n`, { mode: 0o755 });
      await writeFile(join(npmStubDir, "npm-cli.js"), `process.stderr.write(${JSON.stringify(`${stub}\n`)});\nprocess.exit(97);\n`);
      const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${npmStubDir}${delimiter}${process.env.PATH ?? ""}`, npm_execpath: join(npmStubDir, "npm-cli.js") };
      // pnpm's command shims set NODE_PATH to its store's shared node_modules; the CLI must be found without it.
      delete env.NODE_PATH;
      const packageDir = fileURLToPath(new URL("..", import.meta.url));
      const result = spawnSync(process.execPath, [fileURLToPath(new URL("../bin/iterbar.mjs", import.meta.url)), "--help"], { encoding: "utf8", cwd: packageDir, env });
      expect(result.stderr).not.toContain(stub);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("Usage: iterbar <command>");
      expect(result.stdout).toContain("init");
    } finally {
      await rm(npmStubDir, { recursive: true, force: true });
    }
  });
});
