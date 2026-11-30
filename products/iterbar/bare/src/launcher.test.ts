import { spawnSync } from "node:child_process";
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

  it("runs the workspace CLI from this checkout", () => {
    const packageDir = fileURLToPath(new URL("..", import.meta.url));
    const result = spawnSync(process.execPath, [fileURLToPath(new URL("../bin/iterbar.mjs", import.meta.url)), "--help"], { encoding: "utf8", cwd: packageDir });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Usage: iterbar <command>");
    expect(result.stdout).toContain("init");
  });
});
