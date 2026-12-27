import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const version = "0.1.0";
const aliasNotice = "devfn is deprecated. Use devroll instead. This alias will be removed in the next release.\n";
const argv = ["attach", "shop", "--port", "4173", "--", "test-command", "--help", "--version", "--json", "literal space", ""];
let temporary: string;
let frontDoor: string;
let workspace: string;
let caller: string;
let npm: string;

beforeEach(async () => {
  temporary = await realpath(await mkdtemp(path.join(tmpdir(), "devroll-launcher-")));
  frontDoor = path.join(temporary, "front-door");
  workspace = path.join(temporary, "workspace");
  caller = path.join(workspace, "caller folder");
  npm = path.join(temporary, "npm-cli.js");
  await Promise.all([
    mkdir(path.join(frontDoor, "bin"), { recursive: true }),
    mkdir(path.join(frontDoor, "dist"), { recursive: true }),
    mkdir(caller, { recursive: true }),
  ]);
  await Promise.all([
    copyFile(new URL("../dist/launcher.js", import.meta.url), path.join(frontDoor, "dist", "launcher.js")),
    copyFile(new URL("../bin/devroll.mjs", import.meta.url), path.join(frontDoor, "bin", "devroll.mjs")),
    copyFile(new URL("../bin/devfn.mjs", import.meta.url), path.join(frontDoor, "bin", "devfn.mjs")),
    writeFile(path.join(frontDoor, "package.json"), JSON.stringify({ name: "devroll", version, type: "module" })),
    writeFile(path.join(workspace, "package.json"), "{}"),
    writeFile(npm, 'process.stderr.write("Unexpected npm resolution.\\n"); process.exitCode = 99;'),
  ]);
});

afterEach(async () => { await rm(temporary, { recursive: true, force: true }); });

async function placeCli(nodeModules: string) {
  const cli = path.join(nodeModules, "@devroll", "cli");
  await mkdir(cli, { recursive: true });
  await writeFile(path.join(cli, "package.json"), JSON.stringify({
    name: "@devroll/cli", version, exports: { "./package.json": "./package.json" },
    bin: { devroll: "./devroll.mjs", devfn: "./devfn.mjs" },
  }));
  for (const bin of ["devroll", "devfn"]) {
    await writeFile(path.join(cli, bin + ".mjs"), `
      const cwdBeforeRestore = process.cwd();
      const caller = process.env.DEVROLL_LAUNCHER_CWD;
      if (caller !== undefined) process.chdir(caller);
      process.stdout.write(JSON.stringify({
        bin: ${JSON.stringify(bin)}, cwdBeforeRestore, cwd: process.cwd(), args: process.argv.slice(2),
        launcherVersion: process.env.DEVROLL_LAUNCHER_VERSION ?? null,
      }));
      ${bin === "devfn" ? `process.stderr.write(${JSON.stringify(aliasNotice)});` : ""}
      process.exitCode = 3;
    `);
  }
}

function invoke(bin: string) {
  return spawnSync(process.execPath, [path.join(frontDoor, "bin", bin + ".mjs"), ...argv], {
    cwd: workspace,
    env: {
      ...process.env, NODE_OPTIONS: undefined, NODE_PATH: undefined, DEVROLL_LAUNCHER_VERSION: undefined, DEVROLL_LAUNCHER_CWD: undefined,
      INIT_CWD: caller, npm_command: "exec", npm_lifecycle_event: "npx", npm_lifecycle_script: bin,
      npm_package_json: path.join(workspace, "package.json"), npm_execpath: npm,
    },
    encoding: "utf8",
    timeout: 8_000,
  });
}

describe("Devroll front door", () => {
  it.each(["devroll", "devfn"])("selects the installed %s and preserves the original directory and argv", async (bin) => {
    await placeCli(path.join(workspace, "node_modules"));
    const result = invoke(bin);
    expect(result.status, result.stderr).toBe(3);
    expect(result.stderr).toBe(bin === "devfn" ? aliasNotice : "");
    expect(JSON.parse(result.stdout)).toEqual({ bin, cwdBeforeRestore: caller, cwd: caller, args: argv, launcherVersion: null });
  });

  it.skipIf(process.platform === "win32")("resolves the exact version and passes the original invocation to the alias", async () => {
    const resolved = path.join(temporary, "resolved folder");
    const nodeModules = path.join(resolved, "node_modules");
    await placeCli(nodeModules);
    const npmPath = [path.join(nodeModules, ".bin"), path.dirname(process.execPath)].join(path.delimiter);
    const frame = ["DEVROLL_NPM_ENV_BEGIN", npmPath, "", workspace, resolved + "\n", "DEVROLL_NPM_ENV_END"].join("\0");
    await writeFile(npm, `
      const args = process.argv.slice(2);
      if (args[0] !== "exec" || !args.includes(${JSON.stringify("--package=@devroll/cli@" + version)})) {
        process.stderr.write("Unexpected npm arguments.\\n");
        process.exitCode = 99;
      } else {
        process.stdout.write(${JSON.stringify(frame)});
      }
    `);
    const result = invoke("devfn");
    expect(result.status, result.stderr).toBe(3);
    expect(result.stderr).toBe(aliasNotice);
    expect(JSON.parse(result.stdout)).toEqual({
      bin: "devfn", cwdBeforeRestore: resolved, cwd: caller, args: argv, launcherVersion: version,
    });
  });
});
