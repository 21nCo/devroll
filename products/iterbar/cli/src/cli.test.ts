import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/** The built command line; the package's build runs before its tests. */
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

let base: string;

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "iterbar-cli-cwd-")));
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

/** `iterbar init --dry-run` started in `cwd`, with `env` added; it names the project root it would set up. */
function dryRunInit(cwd: string, env: NodeJS.ProcessEnv) {
  const home = join(base, "home");
  return spawnSync(process.execPath, [cli, "init", "--agent", "claude", "--dry-run"], {
    cwd, encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: join(home, ".codex"), ...env },
  });
}

describe("the iterbar command line", () => {
  it("works from the folder the iterbar package's command ran in, where npm started it elsewhere", async () => {
    const workspacePackage = join(base, "packages", "web");
    const caller = join(workspacePackage, "src", "examples");
    await mkdir(caller, { recursive: true });
    const result = dryRunInit(workspacePackage, { ITERBAR_LAUNCHER_CWD: caller });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`Setting up Iterbar in ${caller}`);
  });

  it("stays where it was started without that folder, or when the folder is gone", async () => {
    const started = join(base, "app");
    await mkdir(started, { recursive: true });
    expect(dryRunInit(started, {}).stdout).toContain(`Setting up Iterbar in ${started}`);
    expect(dryRunInit(started, { ITERBAR_LAUNCHER_CWD: join(base, "missing") }).stdout).toContain(`Setting up Iterbar in ${started}`);
  });
});
