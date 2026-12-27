import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { builtinModules } from "node:module";
import { basename, delimiter, dirname, join, resolve } from "node:path";

import { verifyDevrollConsumers } from "./verify-devroll-consumer.mjs";

const root = resolve(import.meta.dirname, "..");
const npmCli = resolve(dirname(process.execPath), process.platform === "win32"
  ? "node_modules/npm/bin/npm-cli.js"
  : "../lib/node_modules/npm/bin/npm-cli.js");
const npmCommand = existsSync(npmCli)
  ? { executable: process.execPath, prefix: [npmCli] }
  : { executable: "npm", prefix: [] };
// pnpm, run as this script was (`pnpm verify:packages` sets npm_execpath to its JavaScript entry), so a Windows
// `.cmd` shim never has to be launched directly; a plain `pnpm` on PATH otherwise.
const pnpmCommand = /pnpm/i.test(process.env.npm_execpath ?? "") && /\.c?js$/i.test(process.env.npm_execpath ?? "")
  ? { executable: process.execPath, prefix: [process.env.npm_execpath] }
  : { executable: "pnpm", prefix: [] };
const temporaryRoot = await mkdtemp(join(tmpdir(), "diffpanel-consumer-"));
const packDirectory = join(temporaryRoot, "packs");
const consumerDirectory = join(temporaryRoot, "consumer");
const repository = join(temporaryRoot, "repository");
const home = join(temporaryRoot, "home");
const packagePaths = [
  "packages/devroll",
  "packages/dev",
  "products/diffpanel/core",
  "products/diffpanel/generation",
  "products/diffpanel/git",
  "products/diffpanel/presentation",
  "products/diffpanel/storage",
  "products/diffpanel/cli",
  "products/iterbar/core",
  "products/iterbar/cli",
  "products/iterbar/bare",
  "products/iterbar/variants",
  "products/iterbar/controls",
  "products/iterbar/bar",
  "products/iterbar/vite",
  "products/iterbar/react",
  "products/iterbar/svelte",
];
// The Iterbar framework packages: the slot registry, the dev controls registry, the bar, the Vite plugin and the React
// and Svelte components.
const frameworkPaths = [
  "products/iterbar/variants",
  "products/iterbar/controls",
  "products/iterbar/bar",
  "products/iterbar/vite",
  "products/iterbar/react",
  "products/iterbar/svelte",
];
// Installed in consumers of their own below: the main consumer has no use for the commands or the dev bar.
const separatelyInstalled = new Set(["packages/dev", "products/diffpanel/cli", "products/iterbar/cli", "products/iterbar/bare", ...frameworkPaths]);
// A package with workspace references is packed with pnpm, as the publish workflow packs it: pnpm writes their
// versions into the packed manifest, where npm pack would leave the workspace references.
const hasWorkspaceReferences = (packagePath) => readFileSync(join(root, packagePath, "package.json"), "utf8").includes('"workspace:');
// The shared launcher behind the iterbar and diffpanel commands: private, so each front door bundles it.
const frontDoorLauncher = "@devroll/front-door-launcher";

/**
 * A front door's command, `bin`, and every file it loads by a relative path, import only Node.js built-ins: the
 * launcher (bundled into its dist) must run before any of the CLI's packages are installed.
 */
function assertCommandLoadsNodeBuiltinsOnly(bin) {
  const builtins = new Set(builtinModules);
  const seen = new Set();
  const visit = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    const source = readFileSync(file, "utf8");
    const specifiers = [
      ...source.matchAll(/^\s*(?:import|export)\b[^;'"]*?\bfrom\s*["']([^"']+)["']/gm),
      ...source.matchAll(/^\s*import\s*["']([^"']+)["']/gm),
      ...source.matchAll(/\b(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/g),
    ].map((match) => match[1]);
    for (const specifier of specifiers) {
      if (specifier.startsWith("./") || specifier.startsWith("../")) visit(resolve(dirname(file), specifier));
      else assert(specifier.startsWith("node:") || builtins.has(specifier), `${file} imports ${specifier}, which is not a Node.js built-in`);
    }
  };
  visit(bin);
  assert(seen.size > 1, `${bin} must load its launcher`);
}

try {
  await Promise.all([packDirectory, consumerDirectory, repository].map((directory) => mkdir(directory, { recursive: true })));
  const tarballs = packagePaths.map((packagePath) => {
    // pnpm prints one object where npm prints a list.
    const pnpmPacked = hasWorkspaceReferences(packagePath);
    const output = pnpmPacked
      ? execFileSync(pnpmCommand.executable, [...pnpmCommand.prefix, "pack", "--json", "--pack-destination", packDirectory], {
        cwd: join(root, packagePath), encoding: "utf8", stdio: ["ignore", "pipe", "inherit"],
      })
      : execFileSync(
        npmCommand.executable,
        [...npmCommand.prefix, "pack", "--json", "--pack-destination", packDirectory],
        { cwd: join(root, packagePath), encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
      );
    const parsed = JSON.parse(output);
    const result = pnpmPacked ? [{ ...parsed, filename: basename(parsed.filename) }] : parsed;
    assert.equal(result.length, 1, `${packagePath} must create one tarball`);
    const packedPaths = result[0].files.map((file) => file.path);
    assert(packedPaths.includes("package.json"), `${packagePath} must include package.json`);
    assert(packedPaths.includes("README.md"), `${packagePath} must include README.md`);
    assert(packedPaths.includes("LICENSE"), `${packagePath} must include LICENSE`);
    assert(packedPaths.some((file) => file.startsWith("dist/") && file.endsWith(".d.ts")), `${packagePath} must include declarations`);
    assert(!packedPaths.some((file) => file.startsWith("src/") || /(^|\/)\w+\.test\.[^.]+$/.test(file)), `${packagePath} must not include sources or tests`);
    return join(packDirectory, result[0].filename);
  });

  await writeFile(join(consumerDirectory, "package.json"), JSON.stringify({
    name: "diffpanel-external-consumer",
    private: true,
    type: "module",
  }, null, 2));
  execFileSync(
    npmCommand.executable,
    [...npmCommand.prefix, "install", "--package-lock=false", "--no-audit", "--no-fund",
      ...tarballs.filter((_, index) => !separatelyInstalled.has(packagePaths[index]))],
    { cwd: consumerDirectory, stdio: "inherit" },
  );

  const consumerScript = String.raw`
    import assert from "node:assert/strict";
    import { execFileSync } from "node:child_process";
    import { readFile, writeFile } from "node:fs/promises";
    import { join } from "node:path";
    import { findTool, tools } from "devroll";
    import { reviewManifestSchema } from "diffpanel";
    import { sha256 } from "diffpanel/node";
    import { formatGenerationInput, generationContract } from "@diffpanel/generation";
    import { captureReview } from "@diffpanel/git";
    import { chapterLabels } from "@diffpanel/presentation";
    import { DiffpanelStore } from "@diffpanel/storage";
    import { feedbackSchema, parseMessage, statusRequestSchema, UnsupportedSchemaVersionError } from "@iterbar/core";
    import { feedbackRecordPath, iterbarPaths } from "@iterbar/core/node";

    const repository = process.argv[2];
    const home = process.argv[3];
    const git = (...args) => execFileSync("git", args, { cwd: repository, stdio: "ignore" });
    git("init", "-b", "main");
    git("config", "user.email", "consumer@example.com");
    git("config", "user.name", "External Consumer");
    await writeFile(join(repository, "example.ts"), "export const value = 1;\n");
    git("add", "example.ts");
    git("commit", "-m", "initial");

    await writeFile(join(repository, "example.ts"), "export const value = 2;\n");
    const worktree = await captureReview({ type: "worktree", repository });
    assert.equal(worktree.files.length, 1);
    git("add", "example.ts");
    const staged = await captureReview({ type: "staged", repository });
    assert.match(staged.scope.indexSha, /^[a-f0-9]{40}$/);
    git("commit", "-m", "update");
    const range = await captureReview({ type: "range", repository, expression: "HEAD~1..HEAD" });
    assert.equal(range.files.length, 1);
    const snapshot = await captureReview({ type: "repository", repository, ref: "HEAD" });
    assert.equal(snapshot.files[0].items[0].kind, "file");

    const store = await DiffpanelStore.open(home);
    try {
      const receipt = await store.createPreparedRun(worktree, { title: "External consumer" });
      const stored = await store.getRun(receipt.runId);
      reviewManifestSchema.parse(stored.manifest);
      assert.match(formatGenerationInput(stored.manifest), /Provider-neutral generation contract/);
      assert.equal(generationContract.version, 1);
      assert.equal((await store.getFileContent(receipt.runId, stored.manifest.files[0].id, "after")).toString(), "export const value = 2;\n");
      assert.equal(store.listRunsPage({ limit: 1 }).runs.length, 1);
    } finally {
      store.close();
    }

    const labels = chapterLabels([{ id: "root", parentId: null, order: 1, title: "Root", summary: "Root.", itemRefs: [], keyChanges: [] }]);
    assert.equal(labels.get("root"), "1");
    assert.equal(sha256("diffpanel").length, 64);
    assert.equal(findTool("diffpanel")?.packageName, "diffpanel");
    assert(tools.length >= 1);

    assert.equal(parseMessage(statusRequestSchema, { schemaVersion: 1, status: "done" }).status, "done");
    assert.equal(parseMessage(statusRequestSchema, { schemaVersion: 2, status: "done" }).status, "done");
    assert.throws(() => parseMessage(statusRequestSchema, { schemaVersion: 3, status: "done" }), UnsupportedSchemaVersionError);
    assert.equal(typeof feedbackSchema.safeParse, "function");
    assert.equal(iterbarPaths(repository).daemonFile, join(repository, ".iterbar", "daemon.json"));
    assert.equal(feedbackRecordPath(repository, "fb_1"), join(repository, ".iterbar", "feedback", "fb_1", "feedback.json"));
    assert.throws(() => feedbackRecordPath(repository, "../fb_1"), { code: "invalid_path_segment" });
  `;
  const consumerScriptPath = join(consumerDirectory, "verify.mjs");
  await writeFile(consumerScriptPath, consumerScript);
  execFileSync(
    process.execPath,
    [consumerScriptPath, repository, home],
    { cwd: consumerDirectory, stdio: "inherit" },
  );
  execFileSync(process.execPath, [join(root, "scripts", "verify-browser-imports.mjs"), consumerDirectory], {
    cwd: consumerDirectory,
    stdio: "inherit",
  });
  assert.throws(() => execFileSync(
    process.execPath,
    [join(root, "scripts", "verify-browser-imports.mjs"), consumerDirectory, "--probe-node-global"],
    { cwd: consumerDirectory, stdio: "pipe" },
  ), /Browser bundle contains a Node\.js-only global/);

  const diffpanelTarball = (packagePath) => tarballs[packagePaths.indexOf(packagePath)];
  const npmInstall = (directory, ...files) => execFileSync(npmCommand.executable, [...npmCommand.prefix, "install", "--package-lock=false", "--no-audit", "--no-fund", ...files], {
    cwd: directory, stdio: "inherit",
  });

  // diffpanel, the front door, on its own: installing it installs the core and zod only (none of the CLI's packages),
  // the schemas import, and its command is packed with the launcher it loads.
  const diffpanelConsumer = join(temporaryRoot, "diffpanel-consumer");
  await mkdir(diffpanelConsumer, { recursive: true });
  await writeFile(join(diffpanelConsumer, "package.json"), JSON.stringify({ name: "diffpanel-consumer", private: true, type: "module" }, null, 2));
  npmInstall(diffpanelConsumer, diffpanelTarball("products/diffpanel/core"));
  const installedPackages = (await readdir(join(diffpanelConsumer, "node_modules"))).filter((name) => !name.startsWith("."));
  assert.deepEqual(installedPackages.sort(), ["diffpanel", "zod"], "installing diffpanel must install only diffpanel and zod");
  const diffpanelManifest = JSON.parse(await readFile(join(diffpanelConsumer, "node_modules", "diffpanel", "package.json"), "utf8"));
  assert.deepEqual(diffpanelManifest.bin, { diffpanel: "./bin/diffpanel.mjs" });
  assert(existsSync(join(diffpanelConsumer, "node_modules", "diffpanel", "dist", "launcher.js")), "diffpanel must pack its launcher");
  assertCommandLoadsNodeBuiltinsOnly(join(diffpanelConsumer, "node_modules", "diffpanel", "bin", "diffpanel.mjs"));
  for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) {
    assert(!(frontDoorLauncher in (diffpanelManifest[field] ?? {})), `diffpanel ${field} must not name ${frontDoorLauncher}`);
  }
  execFileSync(process.execPath, ["--input-type=module", "--eval", String.raw`
    import assert from "node:assert/strict";
    import { validateGeneratedReview } from "diffpanel";
    assert.equal(typeof validateGeneratedReview, "function");
  `], { cwd: diffpanelConsumer, stdio: "inherit" });

  // @diffpanel/cli on its own: it pulls in diffpanel at its own version (from its tarball here), runs its command, and
  // diffpanel's command runs this copy at that version.
  const diffpanelCliConsumer = join(temporaryRoot, "diffpanel-cli-consumer");
  await mkdir(diffpanelCliConsumer, { recursive: true });
  await writeFile(join(diffpanelCliConsumer, "package.json"), JSON.stringify({ name: "diffpanel-cli-consumer", private: true, type: "module" }, null, 2));
  npmInstall(diffpanelCliConsumer, diffpanelTarball("packages/dev"), ...["core", "generation", "git", "storage", "cli"].map((name) => diffpanelTarball(`products/diffpanel/${name}`)));
  const diffpanelCliManifest = JSON.parse(await readFile(join(diffpanelCliConsumer, "node_modules", "@diffpanel", "cli", "package.json"), "utf8"));
  assert(!JSON.stringify(diffpanelCliManifest).includes("workspace:"), "@diffpanel/cli's packed manifest must not name a workspace package");
  // `diffpanel serve` serves the review app the CLI build copies into dist/web.
  const diffpanelWeb = join(diffpanelCliConsumer, "node_modules", "@diffpanel", "cli", "dist", "web");
  const diffpanelWebPage = await readFile(join(diffpanelWeb, "index.html"), "utf8");
  const diffpanelWebAssets = [...diffpanelWebPage.matchAll(/(?:src|href)="\/(assets\/[^"]+)"/g)].map((match) => match[1]);
  assert(diffpanelWebAssets.some((asset) => asset.endsWith(".js")), "@diffpanel/cli must pack the review app's script");
  for (const asset of diffpanelWebAssets) await readFile(join(diffpanelWeb, asset));
  await readFile(join(diffpanelCliConsumer, "node_modules", "@diffpanel", "cli", "THIRD-PARTY-NOTICES.md"));
  assert.equal(diffpanelCliManifest.version, diffpanelManifest.version, "diffpanel and @diffpanel/cli must share one version");
  assert.equal(diffpanelCliManifest.dependencies.diffpanel, diffpanelManifest.version, "@diffpanel/cli must pin diffpanel to its version");
  // A failing npm-cli.js in npm_execpath (which the launcher prefers) and a failing `npm` first on PATH make a launcher
  // that misses the installed CLI fail here instead of fetching the published one.
  const npmStubDir = join(temporaryRoot, "npm-stub");
  await mkdir(npmStubDir, { recursive: true });
  await writeFile(join(npmStubDir, "npm"), "#!/bin/sh\necho 'npm stub: the launcher tried to fetch @diffpanel/cli' >&2\nexit 97\n", { mode: 0o755 });
  // The launcher prefers npm_execpath's npm-cli.js on every platform (on Windows it would otherwise find Node's npm).
  await writeFile(join(npmStubDir, "npm-cli.js"), "process.stderr.write('npm stub: the launcher tried to fetch @diffpanel/cli\\n');\nprocess.exit(97);\n");
  const diffpanelEnv = {
    ...process.env,
    PATH: `${npmStubDir}${delimiter}${process.env.PATH ?? ""}`,
    NODE_PATH: "",
    npm_execpath: join(npmStubDir, "npm-cli.js"),
    DIFFPANEL_HOME: join(temporaryRoot, "diffpanel-home"),
  };
  const diffpanelCommand = (file, ...args) => execFileSync(process.execPath, [file, ...args], { cwd: diffpanelCliConsumer, encoding: "utf8", env: diffpanelEnv });
  const diffpanelCli = join(diffpanelCliConsumer, "node_modules", "@diffpanel", "cli", "dist", "index.js");
  const diffpanelFrontDoor = join(diffpanelCliConsumer, "node_modules", "diffpanel", "bin", "diffpanel.mjs");
  assert.equal(diffpanelCommand(diffpanelCli, "--version").trim(), diffpanelManifest.version);
  assert.equal(diffpanelCommand(diffpanelFrontDoor, "--version").trim(), diffpanelManifest.version);
  assert.match(diffpanelCommand(diffpanelFrontDoor, "--help"), /Usage: diffpanel/);
  assert.equal(JSON.parse(diffpanelCommand(diffpanelFrontDoor, "doctor", "--json")).ok, true);

  // The Iterbar CLI installs on its own (its contracts are bundled, types included) in a project with nothing else,
  // runs, and carries its agent skill for `iterbar init`.
  const cliConsumer = join(temporaryRoot, "cli-consumer");
  await mkdir(cliConsumer, { recursive: true });
  await writeFile(join(cliConsumer, "package.json"), JSON.stringify({ name: "iterbar-cli-consumer", private: true, type: "module" }, null, 2));
  const cliTarball = tarballs[packagePaths.indexOf("products/iterbar/cli")];
  execFileSync(npmCommand.executable, [...npmCommand.prefix, "install", "--package-lock=false", "--no-audit", "--no-fund", cliTarball], {
    cwd: cliConsumer, stdio: "inherit",
  });
  const cliPackage = join(cliConsumer, "node_modules", "@iterbar", "cli");
  assert.deepEqual(await readdir(join(cliConsumer, "node_modules", "@iterbar")), ["cli"], "@iterbar/cli must not pull in other Iterbar packages");
  assert(!existsSync(join(cliConsumer, "node_modules", "iterbar")), "@iterbar/cli must not pull in iterbar");
  const iterbarManifest = JSON.parse(await readFile(join(cliPackage, "package.json"), "utf8"));
  assert(!JSON.stringify(iterbarManifest).includes("workspace:"), "@iterbar/cli's packed manifest must not name a workspace package");
  const iterbarDist = join(cliPackage, "dist");
  const iterbarFiles = await readdir(iterbarDist, { recursive: true, withFileTypes: true });
  for (const file of iterbarFiles) {
    if (!file.isFile() || !/\.(?:js|d\.ts)$/.test(file.name)) continue;
    const output = await readFile(join(file.parentPath, file.name), "utf8");
    assert.doesNotMatch(output, /@devfn\/|@devroll\/(?:dev|local-daemon)\b/, `Unexpected SDK reference in Iterbar CLI's ${file.name}`);
  }
  const iterbarCli = join(iterbarDist, "cli.js");
  assert.match(execFileSync(process.execPath, [iterbarCli, "--help"], { encoding: "utf8" }), /init/);
  const cliHome = join(temporaryRoot, "cli-home");
  await mkdir(cliHome, { recursive: true });
  const initOutput = execFileSync(process.execPath, [iterbarCli, "init", "--agent", "all", "--dry-run", "--root", repository], {
    encoding: "utf8", env: { ...process.env, HOME: cliHome, USERPROFILE: cliHome, CODEX_HOME: join(cliHome, ".codex") },
  });
  assert.match(initOutput, /would install/);
  // Started through the npm bin link (as npx starts it), init knows the CLI it runs from: it names this version.
  if (process.platform !== "win32") {
    const viaBin = execFileSync(join(cliConsumer, "node_modules", ".bin", "iterbar"), ["init", "--agent", "claude", "--dry-run", "--root", repository], {
      encoding: "utf8", env: { ...process.env, HOME: cliHome, USERPROFILE: cliHome, CODEX_HOME: join(cliHome, ".codex") },
    });
    assert.match(viaBin, /runs this CLI with node/, "init started through the bin link must find the CLI it runs from");
  }
  assert(existsSync(join(cliPackage, "skills", "iterbar", "SKILL.md")), "@iterbar/cli must carry its skill");
  // Its library entries type-check for a consumer, with no declaration pointing outside the package.
  const typeCheck = async (directory, lines) => {
    await writeFile(join(directory, "check.mts"), lines.join("\n"));
    execFileSync(process.execPath, [
      join(root, "node_modules", "typescript", "bin", "tsc"), "--noEmit", "--strict", "--skipLibCheck", "false",
      "--module", "nodenext", "--moduleResolution", "nodenext", "--types", "node", "--typeRoots", join(root, "node_modules", "@types"),
      join(directory, "check.mts"),
    ], { cwd: directory, stdio: "inherit" });
  };
  await typeCheck(cliConsumer, [
    'import type { FeedbackStore } from "@iterbar/cli/store";',
    'import type { RunningDaemon } from "@iterbar/cli/daemon";',
    "export type Checked = [FeedbackStore, RunningDaemon];",
  ]);

  // iterbar, the front door: its root entry is @iterbar/core, pinned to its own version, and installing it installs
  // neither the CLI nor the CLI's dependencies. Its store and daemon entries need @iterbar/cli, its optional peer.
  const iterbarConsumer = join(temporaryRoot, "iterbar-consumer");
  await mkdir(iterbarConsumer, { recursive: true });
  await writeFile(join(iterbarConsumer, "package.json"), JSON.stringify({ name: "iterbar-consumer", private: true, type: "module" }, null, 2));
  const tarballOf = (packagePath) => tarballs[packagePaths.indexOf(packagePath)];
  const install = (directory, ...files) => execFileSync(npmCommand.executable, [...npmCommand.prefix, "install", "--package-lock=false", "--no-audit", "--no-fund", ...files], {
    cwd: directory, stdio: "inherit",
  });
  install(iterbarConsumer, tarballOf("products/iterbar/core"), tarballOf("products/iterbar/bare"));
  const bareManifest = JSON.parse(await readFile(join(iterbarConsumer, "node_modules", "iterbar", "package.json"), "utf8"));
  const coreManifest = JSON.parse(await readFile(join(iterbarConsumer, "node_modules", "@iterbar", "core", "package.json"), "utf8"));
  assert(!JSON.stringify(bareManifest).includes("workspace:"), "iterbar's packed manifest must not name a workspace package");
  assert.deepEqual(bareManifest.dependencies, { "@iterbar/core": coreManifest.version }, "iterbar must pin @iterbar/core to its exact version");
  assertCommandLoadsNodeBuiltinsOnly(join(iterbarConsumer, "node_modules", "iterbar", "bin", "iterbar.mjs"));
  assert.equal(bareManifest.version, coreManifest.version, "iterbar and @iterbar/core must share one version");
  assert.deepEqual(bareManifest.peerDependencies, { "@iterbar/cli": `^${bareManifest.version}` });
  for (const name of ["@iterbar/cli", "ws", "@modelcontextprotocol/sdk"]) {
    assert(!existsSync(join(iterbarConsumer, "node_modules", ...name.split("/"))), `installing iterbar must not install ${name}`);
  }
  const iterbarScript = (body) => execFileSync(process.execPath, ["--input-type=module", "--eval", body], { cwd: iterbarConsumer, encoding: "utf8" });
  iterbarScript(String.raw`
    import assert from "node:assert/strict";
    import * as bare from "iterbar";
    import * as core from "@iterbar/core";
    assert.deepEqual(Object.keys(bare).sort(), Object.keys(core).sort());
    assert.equal(bare.parseMessage, core.parseMessage);
    for (const entry of ["iterbar/store", "iterbar/daemon"]) {
      await assert.rejects(import(entry), (error) => error.code === "ERR_MODULE_NOT_FOUND" && error.message.includes("@iterbar/cli"));
    }
  `);
  // With the CLI installed next to it, the store and daemon entries are the CLI's, and its command runs that copy.
  install(iterbarConsumer, tarballOf("products/iterbar/cli"));
  iterbarScript(String.raw`
    import assert from "node:assert/strict";
    import * as store from "iterbar/store";
    import * as daemon from "iterbar/daemon";
    import * as cliStore from "@iterbar/cli/store";
    import * as cliDaemon from "@iterbar/cli/daemon";
    assert.equal(store.openFeedbackStore, cliStore.openFeedbackStore);
    assert.equal(daemon.startDaemon, cliDaemon.startDaemon);
  `);
  const viaFrontDoor = execFileSync(process.execPath, [join(iterbarConsumer, "node_modules", "iterbar", "bin", "iterbar.mjs"), "--help"], {
    encoding: "utf8", env: { ...process.env, NODE_PATH: "", npm_execpath: join(temporaryRoot, "no-npm", "npm-cli.js") },
  });
  assert.match(viaFrontDoor, /Usage: iterbar <command>/);
  await typeCheck(iterbarConsumer, [
    'import { feedbackSchema } from "iterbar";',
    'import type { FeedbackStore } from "iterbar/store";',
    'import type { RunningDaemon } from "iterbar/daemon";',
    "export type Checked = [FeedbackStore, RunningDaemon, typeof feedbackSchema];",
  ]);

  // The framework packages install together from their tarballs (npm adds the vite, react and svelte peers from the
  // registry): every workspace reference is packed as the shared Iterbar version, each entry loads, the Vite plugin
  // returns its plugin, and @iterbar/svelte loads by its package name with its components compiled.
  const frameworkConsumer = join(temporaryRoot, "framework-consumer");
  await mkdir(frameworkConsumer, { recursive: true });
  await writeFile(join(frameworkConsumer, "package.json"), JSON.stringify({ name: "iterbar-framework-consumer", private: true, type: "module" }, null, 2));
  install(frameworkConsumer, tarballOf("products/iterbar/core"), tarballOf("products/iterbar/cli"), ...frameworkPaths.map(tarballOf));
  const iterbarVersion = coreManifest.version;
  for (const packagePath of frameworkPaths) {
    const source = JSON.parse(await readFile(join(root, packagePath, "package.json"), "utf8"));
    const packed = JSON.parse(await readFile(join(frameworkConsumer, "node_modules", ...source.name.split("/"), "package.json"), "utf8"));
    assert(!JSON.stringify(packed).includes("workspace:"), `${source.name}'s packed manifest must not name a workspace package`);
    assert.equal(packed.version, iterbarVersion, `${source.name} must share the Iterbar version`);
    for (const [name, range] of Object.entries(source.dependencies ?? {})) {
      if (range.startsWith("workspace:")) {
        assert.equal(packed.dependencies[name], iterbarVersion, `${source.name} must pin ${name} to the Iterbar version`);
      }
    }
  }
  execFileSync(process.execPath, ["--input-type=module", "--eval", String.raw`
    import assert from "node:assert/strict";
    import { createVariantsRegistry } from "@iterbar/variants";
    import { BAR_TAG, mountIterbarBar } from "@iterbar/bar";
    import { iterbar } from "@iterbar/vite";
    import { Variants } from "@iterbar/react";
    assert.equal(typeof createVariantsRegistry, "function");
    assert.equal(BAR_TAG, "iterbar-bar");
    assert.equal(typeof mountIterbarBar, "function");
    assert.equal(iterbar().name, "iterbar");
    assert.equal(typeof Variants, "function");
  `], { cwd: frameworkConsumer, stdio: "inherit" });
  // @iterbar/controls: the default and ./development entries are the registry (it installs on a page API), while
  // ./production and the production condition are the module that registers nothing.
  const controlsCheck = (specifier, installs) => String.raw`
    import assert from "node:assert/strict";
    const { createDevControlsRegistry, installControlsApi } = await import(${JSON.stringify(specifier)});
    assert.equal(installControlsApi(createDevControlsRegistry(), {}), ${installs}, ${JSON.stringify(specifier)});
  `;
  for (const [conditions, specifier, installs] of [
    [[], "@iterbar/controls", true],
    [[], "@iterbar/controls/development", true],
    [[], "@iterbar/controls/production", false],
    [["--conditions=production"], "@iterbar/controls", false],
  ]) {
    execFileSync(process.execPath, [...conditions, "--input-type=module", "--eval", controlsCheck(specifier, installs)], { cwd: frameworkConsumer, stdio: "inherit" });
  }
  execFileSync(process.execPath, [join(root, "scripts", "verify-svelte-entry.mjs"), frameworkConsumer], { stdio: "inherit" });

  const packedNames = tarballs.map((tarball) => tarball.slice(tarball.lastIndexOf("/") + 1));
  assert.equal(new Set(packedNames).size, packagePaths.length);
  const consumerPackage = await readFile(join(consumerDirectory, "package.json"), "utf8");
  assert.match(consumerPackage, /@diffpanel\/storage/);
  await verifyDevrollConsumers({
    existing: new Map(["devroll", "dev"].map((id) => [id, diffpanelTarball(`packages/${id}`)])),
    browser: process.env.DEVROLL_PACKED_BROWSER === "1",
  });
  process.stdout.write("Published-package external consumer verified.\n");
} finally {
  await rm(temporaryRoot, { recursive: true, force: true });
}
