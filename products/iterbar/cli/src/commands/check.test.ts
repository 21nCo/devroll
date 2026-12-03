import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CHECK_USAGE, runCheckCommand, type ViteCheckModule } from "./check.js";

/** The built command line; the package's build runs before its tests. */
const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
/** The command's environment without the `NODE_PATH` a pnpm run sets, which would find this workspace's packages. */
const CLI_ENV = { ...process.env, NODE_PATH: "" };

let root: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "iterbar-check-cli-")));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function io() {
  const out = { stdout: "", stderr: "" };
  return {
    out,
    io: { stdout: { write: (text: string) => (out.stdout += text, true) }, stderr: { write: (text: string) => (out.stderr += text, true) } },
  };
}

/**
 * A stand-in `@iterbar/vite` installed in the project, whose check answers `passed` and records how it was called and
 * from which directory, as the real one would build from there.
 */
async function installViteCheck(passed: boolean): Promise<void> {
  const pkg = join(root, "node_modules", "@iterbar", "vite");
  await mkdir(join(pkg, "dist"), { recursive: true });
  await writeFile(join(pkg, "package.json"), JSON.stringify({
    name: "@iterbar/vite", type: "module", exports: { "./check": { import: "./dist/check.js", default: "./dist/check.js" } },
  }));
  await writeFile(join(pkg, "dist", "check.js"), `export async function runCheck(options) {
  const call = JSON.stringify({ options, cwd: process.cwd() });
  return { passed: ${passed}, report: "report " + call + "\\n" };
}
`);
}

describe("iterbar check", () => {
  it("passes the app's options to its @iterbar/vite check from the app's folder, and exits by its result", async () => {
    const calls: unknown[] = [];
    const cwd = process.cwd();
    const module = (passed: boolean): ViteCheckModule => ({
      runCheck: async (options) => {
        calls.push({ options, cwd: process.cwd() });
        return { passed, report: passed ? "all single\n" : "pricing: a, b\n" };
      },
    });
    const passing = io();
    expect(await runCheckCommand(["--root", root, "--mode=staging", "--config", "vite.check.ts"], passing.io, async () => module(true))).toBe(0);
    expect(passing.out).toEqual({ stdout: "all single\n", stderr: "" });
    const failing = io();
    expect(await runCheckCommand([`--root=${root}`], failing.io, async () => module(false))).toBe(1);
    expect(failing.out).toEqual({ stdout: "", stderr: "pricing: a, b\n" });
    expect(calls).toEqual([
      { options: { mode: "staging", configFile: join(cwd, "vite.check.ts") }, cwd: root },
      { options: {}, cwd: root },
    ]);
    // Back where it started.
    expect(process.cwd()).toBe(cwd);
  });

  it("fails when the check cannot be loaded or throws, and refuses unknown arguments", async () => {
    const failed = io();
    expect(await runCheckCommand(["--root", root], failed.io, async () => {
      throw new Error("not installed");
    })).toBe(1);
    expect(failed.out.stderr).toBe("iterbar check failed: not installed\n");
    for (const args of [["--watch"], ["--root"], ["--mode", "a", "--mode", "b"]]) {
      const refused = io();
      expect(await runCheckCommand(args, refused.io, async () => {
        throw new Error("never loaded");
      })).toBe(2);
      expect(refused.out.stderr).toContain("Usage: iterbar check");
    }
  });

  it("recognizes flags after a separated option", async () => {
    const argsAndFlags = [
      [["--root", "--mode", "production"], "--root"],
      [["--config", "--mode=staging"], "--config"],
      [["--mode", "--unknown"], "--mode"],
      [["--mode", "-x"], "--mode"],
    ] as const;
    const load = async () => { throw new Error("unexpected check load"); };
    for (const [args, flag] of argsAndFlags) {
      const refused = io();
      expect(await runCheckCommand(args, refused.io, load)).toBe(2);
      const error = `${flag} needs a value (use ${flag}=<value> for one that starts with "-")`;
      expect(refused.out).toEqual({ stdout: "", stderr: `iterbar check: ${error}\n\n${CHECK_USAGE}` });
    }
    for (const help of ["--help", "-h"]) {
      const requested = io();
      expect(await runCheckCommand(["--config", help], requested.io, load)).toBe(0);
      expect(requested.out.stderr).toBe("");
      expect(requested.out.stdout).toContain("Usage: iterbar check");
      expect(requested.out.stdout).toContain("--config=-vite.config.ts");
    }
    for (const [args, mode] of [[["--mode=--help"], "--help"], [["--mode", "-"], "-"]] as const) {
      const accepted = io();
      expect(await runCheckCommand(args, accepted.io, async () => ({
        runCheck: async (options) => ({ passed: true, report: options.mode ?? "" }),
      }))).toBe(0);
      expect(accepted.out).toEqual({ stdout: mode, stderr: "" });
    }
  });

  it("runs the @iterbar/vite check the project has installed, from the command line", async () => {
    await installViteCheck(false);
    const failing = spawnSync(process.execPath, [cli, "check", "--root", root], { encoding: "utf8", env: CLI_ENV });
    expect(failing.status).toBe(1);
    expect(JSON.parse(failing.stderr.replace(/^report /, ""))).toEqual({ options: {}, cwd: root });

    await installViteCheck(true);
    const passing = spawnSync(process.execPath, [cli, "check"], { cwd: root, encoding: "utf8", env: CLI_ENV });
    expect(passing.status).toBe(0);
    expect(passing.stdout).toContain("report ");
  }, 30_000);

  it("fails, saying what to install, in a project without @iterbar/vite", () => {
    const result = spawnSync(process.execPath, [cli, "check", "--root", root], { encoding: "utf8", env: CLI_ENV });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`@iterbar/vite with "iterbar check" support is not installed in ${root}`);
  }, 30_000);
});
