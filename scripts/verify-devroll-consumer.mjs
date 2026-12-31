import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";

import { failingNpm } from "./failing-npm.mjs";

const root = resolve(import.meta.dirname, "..");
const windows = process.platform === "win32";
const npmCli = resolve(dirname(process.execPath), windows
  ? "node_modules/npm/bin/npm-cli.js"
  : "../lib/node_modules/npm/bin/npm-cli.js");
const pnpmCli = /pnpm/i.test(process.env.npm_execpath ?? "") && /\.[cm]?js$/i.test(process.env.npm_execpath ?? "")
  ? process.env.npm_execpath : undefined;
const family = ["dev", "harness", "probe", "review", "tools", "cli", "devroll"];
const nameOf = (id) => id === "devroll" ? id : `@devroll/${id}`;
const installed = (cwd, id) => join(cwd, "node_modules", nameOf(id));
const readJson = async (file) => JSON.parse(await readFile(file, "utf8"));
const probeScripts = join(root, "packages", "probe", "scripts");
const lightEntries = ["ports", "processes", "proxy", "proxy/attach", "host-programs"].map((entry) => `@devroll/dev/${entry}`);

export const consumerEnv = {
  ...process.env,
  PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ""}`,
  NODE_PATH: "",
  NODE_OPTIONS: "",
  NODE_DEBUG: "",
  DEVROLL_LAUNCHER_CWD: undefined,
  DEVROLL_LAUNCHER_VERSION: undefined,
  npm_config_ignore_scripts: "true",
};

export function run(command, args, cwd, options = {}) {
  return execFileSync(command, args, {
    cwd, env: consumerEnv, encoding: "utf8", timeout: 120_000, stdio: ["ignore", "pipe", "inherit"], ...options,
  });
}

export const node = (args, cwd, options) => run(process.execPath, args, cwd, options);
const evaluate = (source, cwd, options) => node(["--input-type=module", "--eval", source], cwd, options);

export async function withConsumerDirectory(action) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "devroll-consumer-")));
  try {
    return await action(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function packFamily(directory, existing = new Map(), ids = family) {
  const tarballs = new Map(existing);
  for (const id of ids) {
    if (tarballs.has(id)) continue;
    const args = ["pack", "--json", "--pack-destination", directory];
    const source = join(root, "packages", id);
    const output = pnpmCli ? node([pnpmCli, ...args], source)
      : windows ? run("bash", ["-c", 'exec pnpm "$@"', "pnpm", ...args], source)
        : run("pnpm", args, source);
    const packed = JSON.parse(output);
    assert.equal(packed.name, nameOf(id));
    const files = packed.files.map(({ path }) => path);
    for (const file of ["package.json", "README.md", "LICENSE"]) {
      assert(files.includes(file), `${packed.name} must ship ${file}`);
    }
    assert(!files.some((file) => /^(src|test|scripts)\//.test(file)), `${packed.name} must ship consumer files`);
    tarballs.set(id, join(directory, basename(packed.filename)));
  }
  return tarballs;
}

function npm(args, cwd) {
  return existsSync(npmCli) ? node([npmCli, ...args], cwd) : run("npm", args, cwd);
}

export async function installConsumer(cwd, tarballs, ids = [...tarballs.keys()], { lockfile = false } = {}) {
  await mkdir(cwd);
  await writeFile(join(cwd, "package.json"), JSON.stringify({ private: true, type: "module" }));
  npm(["install", "--ignore-scripts", `--package-lock=${lockfile}`, "--no-audit", "--no-fund",
    ...ids.map((id) => {
      assert(tarballs.has(id), `Missing tarball for ${nameOf(id)}`);
      return tarballs.get(id);
    })], cwd);
  return cwd;
}

export async function verifyInstalledPackage(cwd, id) {
  const directory = installed(cwd, id);
  assert.equal(await realpath(directory), directory, `${nameOf(id)} must come from the archive`);
  const source = await readJson(join(root, "packages", id, "package.json"));
  const manifest = await readJson(join(directory, "package.json"));
  assert.equal(manifest.name, source.name);
  assert.equal(manifest.version, source.version);
  assert.deepEqual(manifest.exports, source.exports);
  assert.deepEqual(manifest.bin, source.bin);
  for (const file of ["README.md", "LICENSE"]) assert((await lstat(join(directory, file))).isFile());
  for (const entry of Object.values(manifest.exports)) {
    const paths = typeof entry === "string" ? [entry] : Object.values(entry);
    for (const file of paths) assert((await lstat(join(directory, file))).isFile(), `${manifest.name} must ship ${file}`);
  }
  for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    for (const [name, range] of Object.entries(manifest[field] ?? {})) {
      assert.doesNotMatch(range, /^(workspace|file|link):/, `${manifest.name} has a local ${field} entry for ${name}`);
    }
    for (const [name, range] of Object.entries(source[field] ?? {})) {
      if (range !== "workspace:*") continue;
      const dependency = name.slice("@devroll/".length);
      const expected = await readJson(join(root, "packages", dependency, "package.json"));
      assert.equal(manifest[field]?.[name], expected.version, `${manifest.name} must pin ${name}`);
    }
  }
  return manifest;
}

const nativeHelpers = ["arm64", "x64"].map((arch) => `macos-helper/${arch}/probefn-macos-helper`);

const nativeEntries = nativeHelpers.map((file) => `package/${file}`);

export function assertNativeArchive(listing) {
  for (const entry of nativeEntries) {
    const matches = listing.split("\n").filter((line) => line.trimEnd().endsWith(` ${entry}`));
    assert.equal(matches.length, 1, `Expected one archive entry for ${entry}`);
    assert.match(matches[0], /^-rwxr-xr-x\s/, `${entry} must be packed with mode 0755`);
  }
}

async function verifyNative(cwd, tarball) {
  assertNativeArchive(run("tar", ["-tvf", tarball, ...nativeEntries], cwd));
  for (const file of nativeHelpers) {
    const info = await lstat(join(installed(cwd, "probe"), file));
    assert(info.isFile() && info.size > 0, `${file} must be a nonempty regular file`);
    assert.equal(info.mode & 0o777, 0o755, `${file} must install with mode 0755`);
  }
}

async function installedNames(directory) {
  const packages = await readdir(directory, { withFileTypes: true });
  const names = [];
  for (const entry of packages) {
    if (entry.name.startsWith(".")) continue;
    if (entry.name.startsWith("@")) {
      names.push(...(await readdir(join(directory, entry.name))).map((name) => `${entry.name}/${name}`));
    } else {
      names.push(entry.name);
    }
  }
  for (const name of [...names]) {
    const children = join(directory, name, "node_modules");
    if (existsSync(children)) names.push(...await installedNames(children));
  }
  return names.sort();
}

async function checkTypes(cwd, source, types = []) {
  const fixture = join(cwd, "consumer.mts");
  await writeFile(fixture, source);
  const nodeTypes = types.length ? ["--types", types.join(","), "--typeRoots", join(root, "node_modules", "@types")] : [];
  node([join(root, "node_modules", "typescript", "bin", "tsc"), "--strict", "--noEmit", "--skipLibCheck", "false",
    "--module", "NodeNext", "--target", "ES2023", "--noUncheckedSideEffectImports", ...nodeTypes, fixture], cwd);
}

async function catalog(cwd) {
  const marker = join(cwd, "child-process-called");
  const guard = `
    import child from "node:child_process";
    import { writeFileSync } from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    for (const key of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
      child[key] = () => { writeFileSync(${JSON.stringify(marker)}, key); throw new Error("catalog started a process"); };
    }
    syncBuiltinESMExports();
  `;
  const assertions = `
    import assert from "node:assert/strict";
    const { tools, findTool } = await import("devroll");
    assert.deepEqual(tools, [
      { id: "diffpanel", name: "Diffpanel", summary: "Local-first, agent-generated code review chapters across editor surfaces.", packageName: "diffpanel", status: "preview" },
      { id: "iterbar", name: "Iterbar", summary: "Dev-mode bar for switching design variants, annotating UI and sending feedback with runtime evidence to local coding agents.", packageName: "iterbar", status: "preview" },
    ]);
    assert.equal(findTool("diffpanel"), tools[0]);
    assert.equal(findTool("unknown"), undefined);
  `;
  node(["--import", `data:text/javascript,${encodeURIComponent(guard)}`, "--input-type=module", "--eval", assertions], cwd);
  assert(!existsSync(marker), "The catalog import must not call npm or launch any process");
}

async function checkBare(cwd) {
  assert.deepEqual(await installedNames(join(cwd, "node_modules")), ["devroll"]);
  for (const command of ["devroll", "devfn"]) {
    const shim = join(cwd, "node_modules", ".bin", command);
    assert.equal(await realpath(shim), join(installed(cwd, "devroll"), "bin", `${command}.mjs`));
  }
  await catalog(cwd);
  await checkTypes(cwd, `
    import { findTool, tools, type DevrollTool, type DevrollToolStatus } from "devroll";
    export const tool: DevrollTool | undefined = findTool(tools[0].id);
    export const status: DevrollToolStatus | undefined = tool?.status;
  `);
}

async function checkDevDependencies(cwd, additional = []) {
  const names = await installedNames(join(cwd, "node_modules"));
  for (const name of ["@devroll/dev", "@runfn/core", "@runfn/ssh", "yaml", ...additional]) {
    assert(names.includes(name), `Expected the consumer to install ${name}`);
  }
  for (const name of ["@clifn/core", "typescript", "koffi"]) {
    assert(!names.includes(name), `Expected the consumer to omit ${name}`);
  }
}

async function checkDev(cwd) {
  await checkDevDependencies(cwd);
  evaluate(`
    import assert from "node:assert/strict";
    import { access } from "node:fs/promises";
    import { allocateEphemeralPort, withFileLock } from "@devroll/dev/ports";
    import { processExists } from "@devroll/dev/processes";
    import { renderCaddyfile } from "@devroll/dev/proxy";
    import { validateAttachName, validateAttachTarget } from "@devroll/dev/proxy/attach";
    assert((await allocateEphemeralPort()) > 0);
    assert(processExists(process.pid));
    assert.equal(await withFileLock("test.lock", async () => {
      await access("test.lock/owner.json");
      return "held";
    }), "held");
    await assert.rejects(access("test.lock"), { code: "ENOENT" });
    assert.equal(typeof renderCaddyfile([]), "string");
    assert.deepEqual(validateAttachName("test.localhost"), { name: "test", hostname: "test.localhost" });
    assert.deepEqual(validateAttachTarget("[::1]", 3000), { targetHost: "::1", targetPort: 3000 });
  `, cwd);
  await checkTypes(cwd, lightEntries.map((entry, index) =>
    `export * as dev${index} from "${entry}";`).join("\n"), ["node"]);
}

async function checkHarness(cwd) {
  await checkDevDependencies(cwd, ["@devroll/harness"]);
  assert((await lstat(join(installed(cwd, "harness"), "dist", "example-adapter.js"))).isFile());
  evaluate(`
    import assert from "node:assert/strict";
    import { createAgentSession } from "@devroll/harness";
    import { lineAgent } from "@devroll/harness/example";
    import { createFakeAgentCli } from "@devroll/harness/testing";
    import { claudeCode } from "@devroll/harness/claude-code";
    import { codex } from "@devroll/harness/codex";
    import { runProcessGroup } from "@devroll/harness/kit";
    import { startOwnedTurn } from "@devroll/harness/owned";
    import { createCliParser } from "@devroll/harness/protocol";
    for (const entry of [createAgentSession, claudeCode.start, codex.start, runProcessGroup, startOwnedTurn, createCliParser]) {
      assert.equal(typeof entry, "function");
    }
    const fixture = createFakeAgentCli({ kind: "line-agent" });
    try {
      const session = createAgentSession({
        adapter: lineAgent, cwd: fixture.directory, executable: fixture.executable, permission: "read-only",
      });
      try {
        const done = (async () => {
          for await (const event of session.events) if (event.type === "turn.completed") return event;
        })();
        const id = await session.send({ text: "test" });
        assert.equal((await done)?.turnId, id);
        assert.equal((await done)?.status, "completed");
      } finally {
        await session.close();
        await session.closed;
      }
    } finally {
      await fixture.cleanup();
    }
  `, cwd);
  await checkTypes(cwd, `
    import { createAgentSession, type AgentSession, type CreateAgentSessionOptions } from "@devroll/harness";
    export function start(options: CreateAgentSessionOptions): AgentSession { return createAgentSession(options); }
  `, ["node"]);
}

async function checkExports(cwd, ids, { devOnly = false } = {}) {
  const specifiers = [];
  for (const id of ids) {
    const manifest = await verifyInstalledPackage(cwd, id);
    for (const entry of Object.keys(manifest.exports)) {
      if (devOnly && id === "dev" && entry === "./cli") continue;
      if (!entry.endsWith(".json")) specifiers.push(manifest.name + entry.slice(1));
    }
  }
  evaluate(`for (const entry of ${JSON.stringify(specifiers)}) await import(entry);`, cwd);
}

function checkDevChildren(cwd) {
  const dist = join(installed(cwd, "dev"), "dist");
  const entries = [
    ["processes/wrapper.js", [], 1, /requires its launch gate channel/],
    ["proxy/supervisor-main.js", [], 2, /usage: supervisor-main/],
    ["proxy/oauth-relay/serve.js", [], 0, /^$/],
    ["proxy/tunnel/ngrok-connector.js", ["missing-test-config.json"], 1, /ngrok connector failed:.*ENOENT/],
    ["testing/networking/cli.js", ["plan", "--help"], 0, /Usage:.*testing\/networking\/cli\.js/],
    ["cli/index.js", ["--help"], 0, /Usage: devfn/],
  ];
  const env = {
    ...consumerEnv,
    DEVFN_WRAPPED_COMMAND: JSON.stringify([process.execPath, "--version"]),
    DEVFN_REDACT_KEYS: "[]",
  };
  for (const [file, args, status, message] of entries) {
    const result = spawnSync(process.execPath, [join(dist, file), ...args], {
      cwd, env, encoding: "utf8", timeout: 10_000, input: "",
    });
    if (result.error) throw result.error;
    assert.equal(result.status, status, `${file}\n${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout + result.stderr, message, file);
  }
}

async function checkMcp(bin, cwd, env) {
  const child = spawn(process.execPath, [bin, "mcp"], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  const exited = once(child, "close");
  void exited.catch(() => {});
  const timer = setTimeout(() => child.kill("SIGTERM"), 15_000);
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  const lines = createInterface({ input: child.stdout });
  const output = lines[Symbol.asyncIterator]();
  child.stdin.on("error", () => {});
  const send = (message) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  async function request(id, method, params) {
    send({ id, method, params });
    const line = await output.next();
    assert(!line.done, stderr);
    const reply = JSON.parse(line.value);
    assert.equal(reply.id, id);
    assert(!reply.error, JSON.stringify(reply.error));
    return reply.result;
  }
  try {
    const init = await request(1, "initialize", {
      protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test-installed", version: "1.0.0" },
    });
    assert.equal(init.serverInfo.name, "devroll");
    send({ method: "notifications/initialized" });
    const names = (await request(2, "tools/list")).tools.map(({ name }) => name);
    assert.equal(names.length, 31);
    assert.equal(new Set(names).size, 31);
    for (const name of ["devroll_list", "devroll_ps", "devroll_review_report", "devroll_probe_session_list"]) {
      assert(names.includes(name), `Missing ${name}`);
    }
    const response = await request(3, "tools/call", { name: "devroll_list", arguments: {} });
    assert.deepEqual(response.structuredContent.tools.map(({ id }) => id), ["diffpanel", "iterbar"]);
    const invalid = await request(4, "tools/call", {
      name: "devroll_probe_session_list", arguments: { artifactRoot: 123 },
    });
    assert.equal(invalid.isError, true);
    assert.equal(invalid.structuredContent.error.code, "E_MCP_INVALID_ARGS");
    child.stdin.end();
    assert((await output.next()).done, "Unexpected stdout after the final MCP response");
    assert.deepEqual(await exited, [0, null], stderr);
    assert.doesNotMatch(stderr, /^devroll mcp:/m);
  } finally {
    lines.close();
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await exited.catch(() => {});
    clearTimeout(timer);
  }
}

async function checkCli(cwd, { bare = false, browser = false, probes = false, windowsOnly = false } = {}) {
  const cli = installed(cwd, "cli");
  const manifest = await readJson(join(cli, "package.json"));
  const bin = join(cli, manifest.bin.devroll);
  const alias = join(cli, manifest.bin.devfn);
  for (const file of [bin, alias]) assert.match(await readFile(file, "utf8"), /^#!\/usr\/bin\/env node\r?\n/);
  for (const command of ["devroll", "devfn"]) {
    const shim = join(cwd, "node_modules", ".bin", command + (windows ? ".cmd" : ""));
    assert(existsSync(shim), `Missing npm bin for ${command}`);
    if (!windows) assert.equal(await realpath(shim), join(cli, manifest.bin[command]));
  }
  const project = join(cwd, "dev-project");
  await mkdir(project);
  checkDevChildren(cwd);
  await writeFile(join(project, "package.json"), JSON.stringify({ name: "test-packed-cli", private: true }));
  const env = { ...consumerEnv, PLAYWRIGHT_BROWSERS_PATH: join(cwd, "browsers") };
  function invoke(file, argv, status = 0, options = {}) {
    const result = spawnSync(process.execPath, [file, ...argv], {
      cwd: project, env, encoding: "utf8", timeout: 20_000, ...options,
    });
    if (result.error) throw result.error;
    assert.equal(result.status, status, `${argv.join(" ")}\n${result.stdout}\n${result.stderr}`);
    return result;
  }
  const version = invoke(bin, ["--version"]);
  assert.equal(version.stdout.trim(), manifest.version);
  assert.equal(version.stderr, "");
  const notice = "devfn is deprecated. Use devroll instead. This alias will be removed in the next release.";
  const legacy = invoke(alias, ["--version"]);
  assert.equal(legacy.stdout.trim(), manifest.version);
  assert.equal(legacy.stderr.trim(), notice);
  if (!windows) {
    const viaAlias = run(join(cwd, "node_modules", ".bin", "devfn"), ["--help"], project, { env, stdio: "pipe" });
    assert.match(viaAlias, /Usage: devfn/);
  }

  // Writing and then loading the TypeScript fixture resolves both optional peers from inside the packed Dev package.
  const initialized = invoke(bin, ["dev", "init", "--yes"]);
  assert.match(initialized.stdout, /devroll\.config\.ts/);
  assert((await lstat(join(project, "devroll.config.ts"))).isFile());
  const statusArgs = ["--state-dir", join(project, "state"), "--json"];
  const status = invoke(bin, ["ps", "--trust", ...statusArgs]);
  assert.equal(JSON.parse(status.stdout).state, "stopped");
  const aliasStatus = invoke(alias, ["status", ...statusArgs]);
  assert.equal(JSON.parse(aliasStatus.stdout).state, "stopped");
  assert.equal(aliasStatus.stderr.trim(), notice);
  const traced = invoke(bin, ["ps", ...statusArgs], 0, { env: { ...env, NODE_DEBUG: "esm,module" }, maxBuffer: 64 * 1024 * 1024 });
  assert.doesNotMatch(traced.stderr.replaceAll("\\", "/"),
    /\/(?:@devroll\/(?:probe|review|tools)|@mcpfn|@modelcontextprotocol|playwright(?:-core)?|ajv)\//);

  if (bare) {
    const frontDoor = await failingNpm(join(cwd, "failing-npm"), env);
    for (const [command, args, output, stderr] of [
      ["devroll", ["list", "--json"], null, ""],
      ["devfn", ["status", ...statusArgs], "stopped", notice],
    ]) {
      const front = invoke(join(installed(cwd, "devroll"), "bin", `${command}.mjs`), args, 0, { env: frontDoor.env });
      assert.equal(front.stderr.trim(), stderr);
      const result = JSON.parse(front.stdout);
      if (output) assert.equal(result.state, output);
      else assert.deepEqual(result.tools.map(({ id }) => id), ["diffpanel", "iterbar"]);
    }
    assert(!frontDoor.used(), "Launchers must use the installed scoped CLI");
  }
  if (windowsOnly) return;
  await checkMcp(bin, project, env);
  if (probes) await checkProbe(cwd, env);
  if (browser) {
    node([bin, "probe", "browsers", "install", "--with-deps", "chromium"], cwd, { env, stdio: "inherit", timeout: 300_000 });
    const filename = "installed-browser-consumer.mjs";
    await copyFile(join(probeScripts, filename), join(cwd, filename));
    node([filename], cwd, { env, stdio: "inherit" });
  }
}

async function checkProbe(cwd, env, native = false) {
  const sdk = join(root, "packages", "probe", "test", "bare", "packed-sdk.mjs");
  await copyFile(sdk, join(cwd, basename(sdk)));
  node([basename(sdk), ...(native ? ["--native"] : [])], cwd, { env, stdio: "inherit" });
  if (native) return;
  node([join(probeScripts, "installed-cli-consumer.mjs"), cwd], cwd, { env, stdio: "inherit" });
  for (const name of ["event-journal", "scratch"]) {
    const filename = `installed-${name}-consumer.mjs`;
    await copyFile(join(probeScripts, filename), join(cwd, filename));
    node([filename], cwd, { env, stdio: "inherit" });
  }
}

export async function verifyDevrollConsumers({ existing, browser = false, windowsOnly = false } = {}) {
  await withConsumerDirectory(async (directory) => {
    const ids = family.filter((id) => id !== "devroll");
    const packs = await packFamily(directory, existing, windowsOnly ? ids : family);
    if (!windowsOnly) {
      const bare = await installConsumer(join(directory, "bare"), packs, ["devroll"]);
      await verifyInstalledPackage(bare, "devroll");
      await checkBare(bare);
      const dev = await installConsumer(join(directory, "dev"), packs, ["dev"]);
      await verifyRelease(dev, "dev");
      const harness = await installConsumer(join(directory, "harness"), packs, ["dev", "harness"]);
      await verifyInstalledPackage(harness, "harness");
      await checkHarness(harness);
    }
    const cli = await installConsumer(join(directory, "cli"), packs, ids, { lockfile: !windowsOnly });
    if (!windowsOnly) {
      const audit = JSON.parse(npm(["audit", "--omit=dev", "--json"], cli));
      assert.equal(audit.metadata?.vulnerabilities?.total, 0, "Expected a clean production audit");
      await checkExports(cli, ids);
      // Add the bare files without replacing the scoped npm bin links.
      await mkdir(installed(cli, "devroll"));
      run("tar", ["-xf", packs.get("devroll"), "--strip-components=1", "-C", installed(cli, "devroll")], cli);
    }
    await checkCli(cli, { bare: !windowsOnly, browser, probes: !windowsOnly, windowsOnly });
    console.log("Devroll packed consumers verified.");
  });
}

async function verifyRelease(cwd, id, tarball) {
  assert(family.includes(id));
  await verifyInstalledPackage(cwd, id);
  if (id === "devroll") {
    await checkBare(cwd);
    // On the release path the launcher must fetch the already published exact scoped version.
    for (const bin of ["devroll", "devfn"]) {
      const output = node([join(installed(cwd, id), "bin", `${bin}.mjs`), "--version"], cwd);
      assert.equal(output.trim(), (await readJson(join(installed(cwd, id), "package.json"))).version);
    }
    return;
  }
  if (id === "probe") {
    await verifyNative(cwd, resolve(tarball));
    await checkProbe(cwd, consumerEnv, true);
  }
  await checkExports(cwd, [id], { devOnly: id === "dev" });
  if (id === "dev") await checkDev(cwd);
  if (id === "harness") await checkHarness(cwd);
  if (id === "cli") await checkCli(cwd, { probes: true });
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const [mode, ...args] = process.argv.slice(2);
  if (mode === "--release") {
    assert.equal(args.length, 3, "Expected --release <package-id> <consumer-directory> <tarball>");
    await verifyRelease(resolve(args[1]), args[0], args[2]);
  } else {
    assert([undefined, "--browser", "--windows"].includes(mode) && args.length === 0);
    await verifyDevrollConsumers({ browser: mode === "--browser", windowsOnly: mode === "--windows" });
  }
}
