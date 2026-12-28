import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { runCli } from "../../src/cli/index.js";
import { findHostProgram, hostProgram, runHostProgram } from "../../src/config/host-programs.js";
import { PS, systemProgram, windowsPowerShell } from "../../src/config/system-programs.js";
import { ngrokCommand } from "../../src/proxy/tunnel/index.js";

let root: string;
beforeAll(async () => { root = await realpath(await mkdtemp(path.join(tmpdir(), "devfn-host-programs-"))); });
afterAll(async () => { await rm(root, { recursive: true, force: true }); });

async function plant(folder: string, name = "tool"): Promise<string> {
  const file = path.join(folder, name);
  await mkdir(folder, { recursive: true });
  await writeFile(file, `#!/bin/sh\necho "$0"\necho "$PATH"\n`);
  await chmod(file, 0o755);
  return file;
}

describe.skipIf(process.platform === "win32")("installed programs", () => {
  it("are never taken from the checkout, a relative folder or node_modules/.bin", async () => {
    const checkout = path.join(root, "checkout");
    await mkdir(path.join(checkout, ".git"), { recursive: true });
    const inside = [path.join(checkout, "bin"), path.join(checkout, "app", "node_modules", ".bin"), path.join(root, "parent", "node_modules", ".bin")];
    for (const folder of inside) await plant(folder);
    await symlink(inside[0], path.join(root, "linked"));
    const installed = await plant(path.join(root, "installed"));
    const refused = ["bin", ".", "", ...inside, path.join(root, "linked")];
    const env = { PATH: [...refused, path.dirname(installed), "/bin"].join(path.delimiter) };
    const cwd = path.join(checkout, "app");
    const kept = [path.dirname(installed), "/bin"].join(path.delimiter);
    expect(await hostProgram("tool", env, cwd)).toEqual({ file: installed, env: { PATH: kept } });
    expect((await runHostProgram("tool", [], { env, cwd })).stdout).toBe(`${installed}\n${kept}\n`);
    await expect(runHostProgram("tool", [], { env: { PATH: refused.join(path.delimiter) }, cwd })).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("are never taken from a project outside Git or from the checkout around a nested one", async () => {
    const plain = path.join(root, "plain"), outer = path.join(root, "outer"), nested = path.join(outer, "nested");
    await mkdir(path.join(nested, ".git"), { recursive: true });
    await mkdir(path.join(outer, ".git"));
    const installed = await plant(path.join(root, "tools"));
    for (const [folder, cwd] of [[path.join(plain, "bin"), plain], [path.join(outer, "bin"), nested]]) {
      await plant(folder);
      expect((await hostProgram("tool", { PATH: [folder, path.dirname(installed)].join(path.delimiter) }, cwd)).file).toBe(installed);
    }
  });

  it("are never taken from a project that a command names outside the working directory", async () => {
    const named = path.join(root, "named"), entered = path.join(root, "entered");
    for (const project of [named, entered]) await plant(path.join(project, "bin"), "caddy");
    await writeFile(path.join(named, "devroll.config.json"), "{}");
    const env = { PATH: [named, entered].map((project) => path.join(project, "bin")).join(path.delimiter) };
    expect(await findHostProgram("caddy", env)).toBe(path.join(named, "bin", "caddy"));
    // The command stops at the trust question; the folders count from its start.
    const args = ["status", "--json", "--state-dir", path.join(root, "state"), "--config", path.join(named, "devroll.config.json")];
    expect(await runCli(args, { cwd: entered, stdout: () => undefined, stderr: () => undefined })).toBe(1);
    expect(await findHostProgram("caddy", env)).toBeUndefined();
  });

  it("are never taken from the checkout that holds the working directory", async () => {
    const folder = path.join(fileURLToPath(new URL("../..", import.meta.url)), ".test-host-programs");
    const file = await plant(folder, "ngrok");
    try {
      expect(await findHostProgram("ngrok", { PATH: folder })).toBeUndefined();
      await expect(ngrokCommand({ PATH: folder })).rejects.toMatchObject({ code: "DEVFN_TUNNEL_UNAVAILABLE" });
      expect(await findHostProgram("ngrok", { PATH: "" }, [folder])).toBe(file);
    } finally { await rm(folder, { recursive: true, force: true }); }
  });

  it("are still found when the home folder is kept in Git", async () => {
    const home = path.join(root, "home");
    await mkdir(path.join(home, ".git"), { recursive: true });
    await mkdir(path.join(home, "notes"));
    const file = await plant(path.join(home, ".local", "bin"));
    const original = process.env.HOME;
    process.env.HOME = home;
    try { expect((await hostProgram("tool", { PATH: path.dirname(file) }, path.join(home, "notes"))).file).toBe(file); }
    finally { if (original === undefined) delete process.env.HOME; else process.env.HOME = original; }
  });
});

it("names system programs by their full path", () => {
  for (const file of [PS, systemProgram("lsof"), systemProgram("netstat")]) expect(path.isAbsolute(file)).toBe(true);
  expect(path.win32.isAbsolute(windowsPowerShell())).toBe(true);
});

const PACKAGES = ["cli", "dev", "harness", "probe", "review", "tools"];
/** Checks machines for a networking test run; it is not part of any devroll command. */
const EXEMPT = "dev/src/testing/";

/** Child-process calls that name a program without a path, and places that hand an exec function on for such a call. */
function plainProgramNames(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const starters = new Set<string>();
  const found: string[] = [];
  const report = (node: ts.Node) => found.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
  const isStarter = (node: ts.Expression) => starters.has(ts.isPropertyAccessExpression(node) ? node.name.text : ts.isIdentifier(node) ? node.text : "");
  const isPromisify = (node: ts.Node): node is ts.CallExpression => ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "promisify";
  const plain = (node: ts.Node | undefined): boolean => node !== undefined && (ts.isStringLiteralLike(node) ? !/[\\/]/.test(node.text)
    : ts.isConditionalExpression(node) ? plain(node.whenTrue) || plain(node.whenFalse)
      : ts.isBinaryExpression(node) ? plain(node.left) || plain(node.right) : ts.isParenthesizedExpression(node) && plain(node.expression));
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const bindings = node.importClause?.namedBindings;
      if (/^(node:)?child_process$/.test((node.moduleSpecifier as ts.StringLiteral).text)) {
        if (bindings && ts.isNamedImports(bindings)) for (const item of bindings.elements) if (/^[a-z]/.test(item.name.text)) starters.add(item.name.text);
        if (!bindings || !ts.isNamedImports(bindings)) for (const name of ["exec", "execFile", "execFileSync", "execSync", "fork", "spawn", "spawnSync"]) starters.add(name);
      }
      return;
    }
    if (ts.isVariableDeclaration(node) && node.initializer && isPromisify(node.initializer) && ts.isIdentifier(node.name) && isStarter(node.initializer.arguments[0])) {
      starters.add(node.name.text);
      return;
    }
    if (ts.isCallExpression(node) && (isStarter(node.expression) || isPromisify(node.expression) && isStarter(node.expression.arguments[0]))) {
      if (plain(node.arguments[0])) report(node);
      node.arguments.forEach(visit);
      return;
    }
    if (ts.isIdentifier(node) && starters.has(node.text) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)
      && !ts.isTypeQueryNode(node.parent) && !ts.isPropertyAssignment(node.parent) && !ts.isMethodDeclaration(node.parent) && !ts.isPropertySignature(node.parent)) report(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

it("recognizes a program started by its plain name", () => {
  const head = 'import { execFile, spawn } from "node:child_process";\nconst run = promisify(execFile);\n';
  for (const line of ['spawn("git", []);', 'await run("docker", []);', 'spawn(windows ? "cmd.exe" : "/bin/sh");', 'execFile(name ?? "lsof");', 'start({ runner: 1 }, run);', 'class A { constructor(private readonly exec = run) {} }']) {
    expect(plainProgramNames("a.ts", head + line), line).toEqual(["a.ts:3"]);
  }
  for (const line of ['spawn("/usr/bin/git", []);', "spawn(process.execPath, []);", "await run(file, []);", 'other("git");']) expect(plainProgramNames("a.ts", head + line), line).toEqual([]);
});

it("starts no program by its plain name in any package", async () => {
  const packages = fileURLToPath(new URL("../../../", import.meta.url));
  const found: string[] = [];
  let read = 0;
  for (const name of PACKAGES) {
    for (const entry of await readdir(path.join(packages, name, "src"), { recursive: true, withFileTypes: true })) {
      const file = path.relative(packages, path.join(entry.parentPath, entry.name)).split(path.sep).join("/");
      if (!entry.isFile() || !/\.[cm]?tsx?$/.test(file) || /\.test\.ts$/.test(file) || file.startsWith(EXEMPT)) continue;
      read += 1;
      found.push(...plainProgramNames(file, await readFile(path.join(packages, file), "utf8")));
    }
  }
  expect(read).toBeGreaterThan(100);
  expect(found).toEqual([]);
});
