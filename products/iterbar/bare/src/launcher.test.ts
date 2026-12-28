import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CLI_BIN, CLI_PACKAGE } from "./launcher.js";

// The launcher's behaviour is tested in @devroll/front-door-launcher; here, only what this package sets it up with.
describe("the iterbar command", () => {
  it("runs @iterbar/cli's iterbar command", () => {
    expect({ CLI_PACKAGE, CLI_BIN }).toEqual({ CLI_PACKAGE: "@iterbar/cli", CLI_BIN: "iterbar" });
  });

  it("runs the workspace CLI from this checkout, never npm's", async () => {
    // A failing `npm` first on PATH: a launcher that misses the workspace CLI fails here instead of running a published
    // one, which prints the same help.
    const stub = "npm stub: the launcher tried to fetch @iterbar/cli";
    const npmStubDir = await mkdtemp(join(tmpdir(), "iterbar-npm-stub-"));
    try {
      // As Node.js installs npm: a link to npm-cli.js, or on Windows npm.cmd with npm-cli.js in node_modules beside it.
      const npmCli = join(npmStubDir, "node_modules", "npm", "bin", "npm-cli.js");
      await mkdir(dirname(npmCli), { recursive: true });
      await writeFile(npmCli, `process.stderr.write(${JSON.stringify(`${stub}\n`)});\nprocess.exit(97);\n`);
      if (process.platform === "win32") await writeFile(join(npmStubDir, "npm.cmd"), "@exit /b 97\r\n");
      else await symlink(npmCli, join(npmStubDir, "npm"));
      const data = join(npmStubDir, "data");
      const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${npmStubDir}${delimiter}${process.env.PATH ?? ""}`, XDG_DATA_HOME: data, LOCALAPPDATA: data };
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
