import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { load } from "js-yaml";

const root = new URL("../", import.meta.url);
const readJson = async (path) => JSON.parse(await readFile(new URL(path, root), "utf8"));

test("every release target has a publish tag trigger and a matching public package", async () => {
  const targets = await readJson("release-packages.json");
  const workflow = await readFile(new URL(".github/workflows/publish-tag.yml", root), "utf8");
  const triggers = [...workflow.matchAll(/^\s+- '([a-z0-9-]+)-v\*\.\*\.\*'$/gm)].map((match) => match[1]);

  const slugs = targets.map((target) => target.slug);
  assert.equal(new Set(slugs).size, slugs.length, "release target slugs must be unique");
  assert.equal(new Set(triggers).size, triggers.length, "publish tag triggers must be unique");
  assert.deepEqual([...triggers].sort(), [...slugs].sort());
  for (const target of targets) {
    const manifest = await readJson(`${target.path}/package.json`);
    assert.equal(manifest.name, target.name, `${target.path} must publish as ${target.name}`);
    assert(!manifest.private, `${target.name} must not be private`);
    assert.equal(manifest.repository?.directory, target.path, `${target.name} repository.directory must be ${target.path}`);
  }
});

// Every Iterbar package, in the order they are released (README.md, Publishing packages).
const ITERBAR_RELEASE_ORDER = [
  "@iterbar/core",
  "@iterbar/cli",
  "@iterbar/variants",
  "@iterbar/controls",
  "@iterbar/bar",
  "@iterbar/vite",
  "@iterbar/react",
  "@iterbar/svelte",
  "iterbar",
];

test("every Iterbar package releases together at one version", async () => {
  const targets = await readJson("release-packages.json");
  const family = ITERBAR_RELEASE_ORDER.map((name) => {
    const target = targets.find((candidate) => candidate.name === name);
    assert(target, `${name} must be a release target`);
    return target;
  });
  const manifests = await Promise.all(family.map((target) => readJson(`${target.path}/package.json`)));
  const versions = new Set(manifests.map((manifest) => manifest.version));
  assert.equal(versions.size, 1, `every Iterbar package must share one version, found ${[...versions].join(", ")}`);
  const cli = manifests[ITERBAR_RELEASE_ORDER.indexOf("@iterbar/cli")];
  const bare = manifests[ITERBAR_RELEASE_ORDER.indexOf("iterbar")];
  // The front door pins the contracts (pnpm packs workspace:* as the exact version) and runs the CLI at its own
  // version; the CLI is an optional peer only, so installing iterbar never installs it or its dependencies.
  assert.deepEqual(bare.dependencies, { "@iterbar/core": "workspace:*" });
  assert.deepEqual(bare.peerDependencies, { "@iterbar/cli": "workspace:^" });
  assert.deepEqual(bare.peerDependenciesMeta, { "@iterbar/cli": { optional: true } });
  assert.deepEqual(bare.bin, { iterbar: "./bin/iterbar.mjs" });
  assert.deepEqual(cli.bin, { iterbar: "./dist/cli.js" });
});

/**
 * The diffpanel front door: `npx diffpanel` runs @diffpanel/cli at exactly diffpanel's version, so the two release
 * together at one version. Its default install is the core and zod: the CLI (which pins diffpanel, so it is released
 * after it) is never a dependency of any kind, which would also make a workspace cycle.
 */
function assertDiffpanelFrontDoor(bare, cli) {
  assert.equal(bare.version, cli.version, `diffpanel and @diffpanel/cli must share one version, found ${bare.version} and ${cli.version}`);
  assert.deepEqual(bare.bin, { diffpanel: "./bin/diffpanel.mjs" });
  assert.deepEqual(cli.bin, { diffpanel: "./dist/index.js" });
  assert(bare.files?.includes("bin"), "diffpanel must pack its bin folder");
  assert.deepEqual(Object.keys(bare.dependencies ?? {}), ["zod"], "diffpanel must depend on zod only");
  for (const field of ["peerDependencies", "optionalDependencies", "devDependencies"]) {
    assert(!Object.keys(bare[field] ?? {}).some((name) => name.startsWith("@diffpanel/")), `diffpanel ${field} must not name a @diffpanel package`);
  }
  assert.equal(cli.dependencies?.diffpanel, "workspace:*", "@diffpanel/cli must pin diffpanel to its version");
}

test("diffpanel and @diffpanel/cli release together at one version", async () => {
  const targets = await readJson("release-packages.json");
  const manifestOf = async (name) => {
    const target = targets.find((candidate) => candidate.name === name);
    assert(target, `${name} must be a release target`);
    return readJson(`${target.path}/package.json`);
  };
  assertDiffpanelFrontDoor(await manifestOf("diffpanel"), await manifestOf("@diffpanel/cli"));
});

test("the diffpanel front-door check fails when diffpanel and @diffpanel/cli versions differ", async () => {
  const bare = await readJson("products/diffpanel/core/package.json");
  const cli = await readJson("products/diffpanel/cli/package.json");
  assert.doesNotThrow(() => assertDiffpanelFrontDoor(bare, cli));
  assert.throws(() => assertDiffpanelFrontDoor(bare, { ...cli, version: "9.9.9" }), /diffpanel and @diffpanel\/cli must share one version/);
  assert.throws(() => assertDiffpanelFrontDoor({ ...bare, version: "9.9.9" }, cli), /must share one version/);
  assert.throws(() => assertDiffpanelFrontDoor({ ...bare, dependencies: { ...bare.dependencies, "@diffpanel/cli": "workspace:*" } }, cli), /zod only/);
  assert.throws(() => assertDiffpanelFrontDoor({ ...bare, devDependencies: { ...bare.devDependencies, "@diffpanel/cli": "workspace:*" } }, cli), /devDependencies/);
});

test("a release target depends only on workspace packages released before it, pinned to their version", async () => {
  const targets = await readJson("release-packages.json");
  const names = targets.map((target) => target.name);
  const iterbarTargets = names.filter((name) => ITERBAR_RELEASE_ORDER.includes(name));
  assert.deepEqual(iterbarTargets, ITERBAR_RELEASE_ORDER, "release-packages.json must list the Iterbar packages in release order");
  for (const [index, target] of targets.entries()) {
    const manifest = await readJson(`${target.path}/package.json`);
    for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) {
      for (const [name, range] of Object.entries(manifest[field] ?? {})) {
        if (!String(range).startsWith("workspace:")) continue;
        const dependency = names.indexOf(name);
        assert(dependency !== -1, `${target.name} ${field} names ${name}, which is not a release target`);
        assert(dependency < index, `${name} must be released before ${target.name}, which depends on it`);
        // pnpm packs workspace:* as the exact version; optional launcher CLI peers take a caret range.
        const launcherPeer = (target.name === "iterbar" && name === "@iterbar/cli")
          || (target.name === "designplane" && name === "@designplane/cli");
        const expected = launcherPeer && field === "peerDependencies" ? "workspace:^" : "workspace:*";
        assert.equal(range, expected, `${target.name} must name ${name} as ${expected}`);
      }
    }
  }
});

test("the Designplane release waits for the packages its project templates install", async (t) => {
  const path = "products/designplane/bare";
  const manifest = await readJson(`${path}/package.json`);
  const { version } = manifest;
  manifest.dependencies["@designplane/core"] = version;
  manifest.peerDependencies["@designplane/cli"] = `^${version}`;
  const directory = await mkdtemp(join(tmpdir(), "designplane-release-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, "package"));
  await writeFile(join(directory, "package/package.json"), JSON.stringify(manifest));
  const archive = join(directory, "designplane.tgz");
  execFileSync("tar", ["-czf", archive, "-C", directory, "package/package.json"]);

  const workflow = load(await readFile(new URL(".github/workflows/publish-tag.yml", root), "utf8"));
  const step = workflow.jobs.build.steps.find(({ name }) => name === "Verify release family and published workspace dependencies");
  const script = /<<'JS'\n([\s\S]+?)\nJS\n/.exec(step?.run)?.[1];
  assert(script, "the release dependency step must produce the npm lookup list");
  const dependencies = execFileSync(process.execPath, ["--input-type=module", "-", path], {
    cwd: root, input: script, encoding: "utf8", env: { ...process.env, PACKED_TARBALL: archive },
  }).trim().split("\n");
  assert(dependencies.includes(`@designplane/vite ${version} designplane-vite`));
  for (const name of ["vite", "react", "svelte"]) {
    assert(dependencies.includes(`@iterbar/${name} 0.6.0 iterbar-${name}`));
  }
});

test("the Devroll family releases in dependency order at one version", async () => {
  const targets = await readJson("release-packages.json");
  const names = ["@devroll/dev", "@devroll/harness", "@devroll/probe", "@devroll/review", "@devroll/tools", "@devroll/cli", "devroll"];
  const family = targets.slice(0, names.length);
  assert.deepEqual(family.map(({ name }) => name), names);
  assert.deepEqual(family.map(({ path }) => path),
    ["dev", "harness", "probe", "review", "tools", "cli", "devroll"].map((directory) => `packages/${directory}`));
  const workflow = await readFile(new URL(".github/workflows/publish-tag.yml", root), "utf8");
  const triggers = [...workflow.matchAll(/^\s+- '([a-z0-9-]+)-v\*\.\*\.\*'$/gm)].map((match) => match[1]);
  assert.deepEqual(triggers.slice(0, names.length), family.map(({ slug }) => slug));
  const manifests = await Promise.all(family.map(({ path }) => readJson(`${path}/package.json`)));
  assert.equal(new Set(manifests.map(({ version }) => version)).size, 1);
  const cli = manifests.at(-2);
  const bare = manifests.at(-1);
  for (const field of ["dependencies", "optionalDependencies", "peerDependencies"]) {
    assert.deepEqual(bare[field] ?? {}, {}, `devroll must have no ${field}`);
  }
  assert.equal(bare.devDependencies["@devroll/cli"], "workspace:*");
  for (const [index, dependencies] of [
    [1, ["@devroll/dev"]],
    [2, ["@devroll/dev"]],
    [3, ["@devroll/dev", "@devroll/harness"]],
    [5, ["@devroll/dev", "@devroll/probe", "@devroll/review", "@devroll/tools"]],
  ]) {
    const actual = Object.entries(manifests[index].dependencies).filter(([name]) => name.startsWith("@devroll/"));
    assert.deepEqual(Object.fromEntries(actual), Object.fromEntries(dependencies.map((name) => [name, "workspace:*"])));
  }
  assert.deepEqual(bare.bin, { devroll: "./bin/devroll.mjs", devfn: "./bin/devfn.mjs" });
  assert.deepEqual(cli.bin, { devroll: "./dist/bin.js", devfn: "./dist/devfn.js" });
});
