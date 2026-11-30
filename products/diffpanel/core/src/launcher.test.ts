import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CLI_BIN, CLI_PACKAGE, CWD_ENV, LAUNCHED_ENV } from "./launcher.js";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };

// The launcher's behaviour is tested in @devroll/front-door-launcher; here, only what this package sets it up with.
describe("the diffpanel command", () => {
  it("runs @diffpanel/cli's diffpanel command, marked with the DIFFPANEL_LAUNCHER_ variables @diffpanel/cli reads", () => {
    expect({ CLI_PACKAGE, CLI_BIN, LAUNCHED_ENV, CWD_ENV }).toEqual({
      CLI_PACKAGE: "@diffpanel/cli", CLI_BIN: "diffpanel", LAUNCHED_ENV: "DIFFPANEL_LAUNCHER_VERSION", CWD_ENV: "DIFFPANEL_LAUNCHER_CWD",
    });
  });

  it("loads the built launcher, which names @diffpanel/cli at this package's version", () => {
    // This package does not depend on @diffpanel/cli, so its command does not find one; marked as launched by npm, it
    // stops before starting npm.
    const env: NodeJS.ProcessEnv = { ...process.env, [LAUNCHED_ENV]: version };
    delete env.NODE_PATH;
    const result = spawnSync(process.execPath, [fileURLToPath(new URL("../bin/diffpanel.mjs", import.meta.url)), "--version"], { encoding: "utf8", cwd: tmpdir(), env });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`diffpanel: npm ran this command again instead of @diffpanel/cli@${version}`);
  });
});
