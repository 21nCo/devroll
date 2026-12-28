import { execFile } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { loadTrustedDevFnConfig, trustProject } from "../../src/config/index.js";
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

  it("are not taken from a project named with --config, after the command only once its manifest was loaded", async () => {
    const named = path.join(root, "named"), entered = path.join(root, "entered"), started = path.join(root, "started.txt");
    const caddy = path.join(named, "bin", "caddy"), manifest = path.join(named, "devroll.config.json"), stateDir = path.join(root, "state");
    await mkdir(path.dirname(caddy), { recursive: true });
    await mkdir(entered);
    await writeFile(caddy, `#!/bin/sh\necho "$1" >> "${started}"\n`, { mode: 0o700 });
    const env = { PATH: path.dirname(caddy), HOME: path.join(root, "empty-home"), DEVFN_PROXY_SUPERVISOR: "off" };
    let output = "";
    expect(await runCli(["attach", "app", "--port", "9", "--json", "--state-dir", stateDir, "--config", manifest], { cwd: entered, env, stdout: (text) => { output += text; }, stderr: () => undefined })).toBe(1);
    expect(output).toContain("DEVFN_PROXY_UNAVAILABLE");
    await expect(readFile(started)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await findHostProgram("caddy", env)).toBe(caddy);

    await writeFile(manifest, JSON.stringify({ version: 1, project: { id: "named" }, profiles: { default: {} } }));
    await trustProject(named, manifest, stateDir);
    await loadTrustedDevFnConfig({ configPath: manifest, stateDir });
    expect(await findHostProgram("caddy", env)).toBeUndefined();
  });

  it("are recognized as part of the project when a link spells its folder in another letter case", async (context) => {
    const project = path.join(root, "cased", "Project");
    const outside = path.join(root, "cased", "bin");
    await mkdir(path.join(project, ".git"), { recursive: true });
    await mkdir(outside);
    if (await access(path.join(root, "CASED", "project")).then(() => false, () => true)) return context.skip("The disk tells letter case apart.");
    await symlink("/bin/sh", path.join(project, "tool"));
    await symlink(outside, path.join(project, "way-out"));
    await symlink(path.join(root, "CASED", "project", "tool"), path.join(outside, "tool"));
    await symlink(path.join(root, "CASED", "project", "way-out"), path.join(root, "cased", "way-in"));
    const plain = await plant(outside, "plain");
    await expect(hostProgram("tool", { PATH: outside }, project)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(hostProgram("plain", { PATH: path.join(root, "cased", "way-in") }, project)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await hostProgram("plain", { PATH: outside }, project)).file).toBe(plain);
  });

  it("are judged by every place a link leads through", async () => {
    const project = path.join(root, "linked-project"), outside = path.join(root, "links"), prefix = path.join(root, "prefix");
    const programs = {
      own: await plant(path.join(project, "tool"), "own"),
      dependency: await plant(path.join(root, "elsewhere", "node_modules", "dependency"), "dependency"),
      global: await plant(path.join(prefix, "lib", "node_modules", "global"), "global"),
    };
    await mkdir(outside);
    await mkdir(path.join(prefix, "bin"));
    await symlink(programs.own, path.join(outside, "own"));
    await symlink(programs.dependency, path.join(outside, "dependency"));
    await symlink(programs.global, path.join(prefix, "bin", "global"));
    // A link of the project that leads outside again: the project still decides what runs.
    await symlink("/bin/sh", path.join(project, "tool", "chained"));
    await symlink(path.join(project, "tool", "chained"), path.join(outside, "chained"));
    await symlink(outside, path.join(project, "way-out"));
    await symlink(path.join(project, "way-out"), path.join(root, "way-in"));
    await plant(outside, "plain");
    // Here the system enters the project before it goes up again.
    await symlink(path.join(project, "tool"), path.join(root, "hop"));
    await symlink("hop/../way-out", path.join(root, "dotted"));
    for (const folder of ["way-in", "dotted"])
      await expect(hostProgram("plain", { PATH: path.join(root, folder) }, project), folder).rejects.toMatchObject({ code: "ENOENT" });
    const env = { PATH: [outside, path.join(prefix, "bin")].join(path.delimiter) };
    expect((await hostProgram("plain", env, project)).file).toBe(path.join(outside, "plain"));
    for (const name of ["own", "dependency", "chained"]) await expect(hostProgram(name, env, project), name).rejects.toMatchObject({ code: "ENOENT" });
    // npm install --global links its programs like this.
    expect((await hostProgram("global", env, project)).file).toBe(path.join(prefix, "bin", "global"));
    const installed = await plant(path.join(root, "own-installed"), "own");
    expect((await hostProgram("own", { PATH: [outside, path.dirname(installed)].join(path.delimiter) }, project)).file).toBe(installed);
  });

  it("are never taken from the project a tool was started in when it works on another one", async () => {
    const first = path.join(root, "first"), second = path.join(root, "second");
    await mkdir(path.join(second, ".git"), { recursive: true });
    const refused = [path.join(first, "node_modules", ".bin"), path.join(first, "node_modules", "package", "bin"), path.join(first, "bin")];
    for (const folder of refused) await plant(folder);
    const installed = await plant(path.join(root, "installed-for-both"));
    const script = path.join(first, "tool.mjs");
    const load = `const { hostProgram } = await import(${JSON.stringify(new URL("../../src/config/host-programs.ts", import.meta.url).href)});`;
    const leave = `process.chdir(${JSON.stringify(second)});`;
    // A host may load the lookup only after it has left the first project; then the variables of the shell or npm name it.
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== "PWD" && name !== "INIT_CWD"));
    for (const [order, variables] of [[[load, leave], {}], [[leave, load], { PWD: first }], [[leave, load], { INIT_CWD: first }]] as const) {
      await writeFile(script, `${order.join("\n")}
console.log(JSON.stringify(await hostProgram("tool", process.env, process.cwd()).then(({ file, env }) => [file, env.PATH])));`);
      const { stdout } = await promisify(execFile)(process.execPath, ["--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx/esm")).href, script],
        { cwd: first, env: { ...inherited, ...variables, PATH: [...refused, path.dirname(installed)].join(path.delimiter) } });
      expect(JSON.parse(stdout), order.join(" ")).toEqual([installed, path.dirname(installed)]);
    }
  });

  it("are never taken from the checkout that holds the working directory", async () => {
    const folder = path.join(fileURLToPath(new URL("../..", import.meta.url)), ".test-host-programs");
    await plant(folder, "ngrok");
    try {
      expect(await findHostProgram("ngrok", { PATH: folder })).toBeUndefined();
      await expect(ngrokCommand({ PATH: folder })).rejects.toMatchObject({ code: "DEVFN_TUNNEL_UNAVAILABLE" });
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
