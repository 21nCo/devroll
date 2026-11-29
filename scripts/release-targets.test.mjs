import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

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
        // pnpm packs workspace:* as the exact version; only iterbar's optional CLI peer takes a caret range.
        const expected = target.name === "iterbar" && field === "peerDependencies" ? "workspace:^" : "workspace:*";
        assert.equal(range, expected, `${target.name} must name ${name} as ${expected}`);
      }
    }
  }
});
