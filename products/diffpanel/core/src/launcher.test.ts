import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { BUILD_PACKAGES, CLI_BIN, CLI_PACKAGE } from "./launcher.js";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };

// The launcher's behaviour is tested in @devroll/front-door-launcher; here, only what this package sets it up with.
describe("the diffpanel command", () => {
  it("runs @diffpanel/cli's diffpanel command, and builds the review store's native module", () => {
    expect({ CLI_PACKAGE, CLI_BIN, BUILD_PACKAGES }).toEqual({ CLI_PACKAGE: "@diffpanel/cli", CLI_BIN: "diffpanel", BUILD_PACKAGES: ["better-sqlite3"] });
  });

  it("loads the built launcher, which names @diffpanel/cli at this package's version", () => {
    // This package does not depend on @diffpanel/cli, so its command does not find one. A file stands where the user's
    // data folder would be, outside the folder the command runs in, so it stops before starting npm.
    const folder = mkdtempSync(join(tmpdir(), "diffpanel-launcher-"));
    try {
      const data = join(folder, "data");
      const project = join(folder, "project");
      writeFileSync(data, "");
      mkdirSync(project);
      const env: NodeJS.ProcessEnv = { ...process.env, XDG_DATA_HOME: data, LOCALAPPDATA: data };
      const result = spawnSync(process.execPath, [fileURLToPath(new URL("../bin/diffpanel.mjs", import.meta.url)), "--version"], { encoding: "utf8", cwd: project, env });
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/^diffpanel: could not prepare /u);
      expect(result.stderr).toContain(`for @diffpanel/cli@${version}`);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});
