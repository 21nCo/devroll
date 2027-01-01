import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const version = "0.2.1";
const aliasNotice = "devfn is deprecated. Use devroll instead. This alias will be removed in the next release.\n";
const argv = ["attach", "shop", "--port", "4173", "--", "test-command", "--help", "--version", "--json", "literal space", ""];
let temporary: string;
let frontDoor: string;
let workspace: string;
let caller: string;
let npm: string;

beforeEach(async () => {
  temporary = await realpath(await mkdtemp(path.join(tmpdir(), "devroll-launcher-")));
  frontDoor = path.join(temporary, "installation", "node_modules", "devroll");
  workspace = path.join(temporary, "workspace");
  caller = path.join(workspace, "caller folder");
  npm = path.join(temporary, "npm");
  // As Node.js installs npm: a link to npm-cli.js, or on Windows npm.cmd with npm-cli.js in node_modules beside it.
  const npmCli = path.join(npm, "node_modules", "npm", "bin", "npm-cli.js");
  await Promise.all([
    mkdir(path.join(frontDoor, "bin"), { recursive: true }),
    mkdir(path.join(frontDoor, "dist"), { recursive: true }),
    mkdir(caller, { recursive: true }),
    mkdir(path.dirname(npmCli), { recursive: true }),
  ]);
  await Promise.all([
    copyFile(new URL("../dist/launcher.js", import.meta.url), path.join(frontDoor, "dist", "launcher.js")),
    copyFile(new URL("../bin/devroll.mjs", import.meta.url), path.join(frontDoor, "bin", "devroll.mjs")),
    copyFile(new URL("../bin/devfn.mjs", import.meta.url), path.join(frontDoor, "bin", "devfn.mjs")),
    writeFile(path.join(frontDoor, "package.json"), JSON.stringify({ name: "devroll", version, type: "module" })),
    writeFile(path.join(workspace, "package.json"), "{}"),
    writeFile(npmCli, 'process.stderr.write("Unexpected npm start.\\n"); process.exitCode = 99;'),
    process.platform === "win32" ? writeFile(path.join(npm, "npm.cmd"), "@exit /b 99\r\n") : symlink(npmCli, path.join(npm, "npm")),
  ]);
});

afterEach(async () => { await rm(temporary, { recursive: true, force: true }); });

async function placeCli(folder: string) {
  const cli = path.join(folder, "node_modules", "@devroll", "cli");
  await mkdir(cli, { recursive: true });
  await writeFile(path.join(cli, "package.json"), JSON.stringify({
    name: "@devroll/cli", version, bin: { devroll: "./devroll.mjs", devfn: "./devfn.mjs" },
  }));
  for (const bin of ["devroll", "devfn"]) {
    await writeFile(path.join(cli, bin + ".mjs"), `
      import { fileURLToPath } from "node:url";
      process.stdout.write(JSON.stringify({ bin: ${JSON.stringify(bin)}, file: fileURLToPath(import.meta.url), cwd: process.cwd(), args: process.argv.slice(2) }));
      ${bin === "devfn" ? `process.stderr.write(${JSON.stringify(aliasNotice)});` : ""}
      process.exitCode = 3;
    `);
  }
  return cli;
}

function invoke(bin: string) {
  const data = path.join(temporary, "data");
  return spawnSync(process.execPath, [path.join(frontDoor, "bin", bin + ".mjs"), ...argv], {
    cwd: workspace,
    env: {
      ...process.env, PATH: [npm, process.env.PATH ?? ""].join(path.delimiter), NODE_OPTIONS: undefined, XDG_DATA_HOME: data, LOCALAPPDATA: data,
      INIT_CWD: caller, npm_command: "exec", npm_lifecycle_event: "npx", npm_lifecycle_script: bin,
      npm_package_json: path.join(workspace, "package.json"),
    },
    encoding: "utf8",
    timeout: 8_000,
  });
}

describe("Devroll front door", () => {
  // The CLI in the workspace the command is run in is never the one that runs.
  it.each([
    ["devroll", "installed next to it", ["installation"]], ["devfn", "installed next to it", ["installation"]],
    ["devroll", "fetched before", ["data", "devroll", "cli", "@devroll", "cli", version]], ["devfn", "fetched before", ["data", "devroll", "cli", "@devroll", "cli", version]],
  ])("runs %s from the CLI %s with the original directory and argv", async (bin, _place, folder) => {
    await placeCli(workspace);
    const cli = await placeCli(path.join(temporary, ...folder));
    const result = invoke(bin);
    expect(result.status, result.stderr).toBe(3);
    expect(result.stderr).toBe(bin === "devfn" ? aliasNotice : "");
    expect(JSON.parse(result.stdout)).toEqual({ bin, file: path.join(cli, bin + ".mjs"), cwd: caller, args: argv });
  });

  it("has npm fetch the CLI when only the workspace has one", async () => {
    await placeCli(workspace);
    const result = invoke("devroll");
    expect(result.status).toBe(99);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Unexpected npm start.");
    expect(result.stderr).toContain(`npm install --global @devroll/cli@${version}\n`);
  });
});
