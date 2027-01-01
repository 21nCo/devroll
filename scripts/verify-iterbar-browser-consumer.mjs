import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, posix, relative, resolve, sep } from "node:path";
import { load } from "js-yaml";

// Called after the example apps' browser tests have built the packages.
const root = resolve(import.meta.dirname, "..");
const examples = join(root, "products/iterbar/examples");
const temporaryRoot = await mkdtemp(join(await realpath(tmpdir()), "iterbar-browser-consumer-"));
const run = (cwd, executable, args, options = {}) =>
  execFileSync(executable, args, { cwd, timeout: 240_000, stdio: "inherit", ...options });
const json = async (file) => JSON.parse(await readFile(file, "utf8"));
const packageNames = ["core", "cli", "variants", "controls", "bar", "vite", "react", "svelte"];
const runtimeDependencies = (manifest) => ({ ...manifest.dependencies, ...manifest.optionalDependencies });
const withoutPeers = (version) => version.split("(")[0];

function pinWorkspaceDependencies(manifest, workspace, entry, localPackages, namesByDirectory) {
  const importers = new Set([entry]);
  const snapshots = new Set();
  const overrides = Object.create(null);
  const pin = (parent, name, version) => {
    snapshots.add(`${name}@${version}`);
    const expected = withoutPeers(version);
    const dependencies = overrides[parent] ??= Object.create(null);
    assert(!dependencies[name] || dependencies[name] === expected, `Conflicting workspace pins for ${parent} → ${name}`);
    dependencies[name] = expected;
  };

  for (const directory of importers) {
    const importer = workspace.importers[directory];
    const isExample = directory === entry;
    const fields = isExample ? ["dependencies", "devDependencies"] : ["dependencies", "optionalDependencies"];
    for (const field of fields) {
      for (const [name, { version }] of Object.entries(importer[field] ?? {})) {
        if (version.startsWith("link:")) {
          importers.add(posix.normalize(posix.join(directory, version.slice("link:".length))));
        } else if (isExample) {
          manifest[field][name] = withoutPeers(version);
          snapshots.add(`${name}@${version}`);
        } else {
          const parent = namesByDirectory.get(directory);
          assert(parent, `Missing a packed manifest for ${directory}`);
          pin(parent, name, version);
        }
      }
    }
  }

  for (const snapshot of snapshots) {
    const { dependencies, optionalDependencies } = workspace.snapshots[snapshot];
    for (const [name, version] of Object.entries({ ...dependencies, ...optionalDependencies })) {
      pin(withoutPeers(snapshot), name, version);
    }
  }

  // A unique pinned version also covers packages npm hoists out of a parent-specific override.
  const versions = new Map();
  for (const key of Object.keys(workspace.packages)) {
    const split = key.lastIndexOf("@");
    const name = key.slice(0, split);
    const version = key.slice(split + 1);
    if (!versions.has(name)) versions.set(name, new Set());
    versions.get(name).add(version);
  }
  for (const [name, pins] of versions) {
    if (pins.size === 1 && !localPackages.has(name)) overrides[name] = [...pins][0];
  }
  manifest.overrides = overrides;
}

function verifyRegistryPins(lock, localPackages, workspacePackages) {
  const localDirectories = new Set([...localPackages].map((name) => `node_modules/${name}`));
  for (const [directory, entry] of Object.entries(lock.packages)) {
    if (!directory || localDirectories.has(directory)) continue;
    const name = entry.name ?? directory.split("node_modules/").at(-1);
    const key = `${name}@${entry.version}`;
    const resolution = workspacePackages[key]?.resolution;
    assert(entry.resolved && new URL(entry.resolved).origin === "https://registry.npmjs.org",
      `Unexpected registry URL for ${key} in a packed consumer`);
    assert(resolution?.integrity && resolution.integrity === entry.integrity,
      `Packed consumer dependency ${key} does not match an approved workspace pin`);
  }
}

try {
  const workspace = load(await readFile(join(root, "pnpm-lock.yaml"), "utf8"));
  const packs = join(temporaryRoot, "packs");
  await mkdir(packs);
  const tarballs = new Map();
  const manifests = new Map();
  const namesByDirectory = new Map();
  const releasePaths = new Map((await json(join(root, "release-packages.json"))).map(({ name, path }) => [name, path]));
  const directories = new Set(packageNames.map((name) => `products/iterbar/${name}`));
  for (const path of directories) {
    const directory = join(root, path);
    const manifest = await json(join(directory, "package.json"));
    namesByDirectory.set(path, manifest.name);
    for (const [dependency, range] of Object.entries(runtimeDependencies(manifest))) {
      if (!range.startsWith("workspace:")) continue;
      assert(releasePaths.has(dependency), `Missing a release path for ${dependency}`);
      directories.add(releasePaths.get(dependency));
    }
    const workspaceReferences = JSON.stringify(manifest).includes('"workspace:');
    const executable = workspaceReferences ? "pnpm" : "npm";
    const output = run(directory, executable, ["pack", "--json", "--pack-destination", packs], {
      encoding: "utf8", stdio: ["ignore", "pipe", "inherit"],
    });
    const result = JSON.parse(output);
    const archive = basename(workspaceReferences ? result.filename : result[0].filename);
    tarballs.set(manifest.name, `file:../packs/${archive}`);
    manifests.set(manifest.name, manifest);
  }

  for (const name of ["vite-react", "sveltekit"]) {
    const source = join(examples, name);
    const app = join(temporaryRoot, name);
    await cp(source, app, { recursive: true, filter: (file) => {
      const entry = relative(source, file).split(sep)[0];
      return !["node_modules", "dist", ".svelte-kit", ".iterbar"].includes(entry);
    } });
    const manifest = await json(join(app, "package.json"));
    const packages = new Set();
    for (const field of ["dependencies", "devDependencies"]) {
      for (const [dependency, range] of Object.entries(manifest[field] ?? {})) {
        if (!range.startsWith("workspace:")) continue;
        assert(tarballs.has(dependency), `Missing a tarball for ${dependency}`);
        manifest[field][dependency] = tarballs.get(dependency);
        packages.add(dependency);
      }
    }
    for (const dependency of packages) {
      for (const [child, range] of Object.entries(runtimeDependencies(manifests.get(dependency)))) {
        if (!range.startsWith("workspace:")) continue;
        assert(tarballs.has(child), `Missing a tarball for ${child}`);
        if (!packages.has(child)) manifest.dependencies[child] = tarballs.get(child);
        packages.add(child);
      }
    }
    const manifestFile = join(app, "package.json");
    const consumerManifest = JSON.stringify(manifest);
    pinWorkspaceDependencies(manifest, workspace, `products/iterbar/examples/${name}`, manifests, namesByDirectory);
    await writeFile(manifestFile, JSON.stringify(manifest));
    if (name === "vite-react") {
      const config = await json(join(app, "tsconfig.json"));
      config.extends = "./tsconfig.base.json";
      await writeFile(join(app, "tsconfig.json"), JSON.stringify(config));
      await cp(join(root, "tsconfig.base.json"), join(app, "tsconfig.base.json"));
    }

    // Resolve metadata without installing or running dependencies. Check every registry artifact before npm ci.
    const npmFlags = ["--ignore-scripts", "--include=dev", "--no-audit", "--no-fund"];
    const npmOptions = { env: { ...process.env, NODE_PATH: "" } };
    run(app, "npm", ["install", "--package-lock-only", ...npmFlags], npmOptions);
    const lock = await json(join(app, "package-lock.json"));
    verifyRegistryPins(lock, packages, workspace.packages);
    for (const dependency of packages) {
      assert.equal(lock.packages[`node_modules/${dependency}`]?.resolved, tarballs.get(dependency),
        `${dependency} must resolve from the packed fixture tarball`);
    }
    run(app, "npm", ["ci", ...npmFlags], npmOptions);

    // Check the packed declarations against the installed graph with its original ranges.
    await writeFile(manifestFile, consumerManifest);
    run(app, "npm", ["ls", "--all", "--include=dev"], { ...npmOptions, stdio: ["ignore", "ignore", "inherit"] });

    for (const dependency of packages) {
      const installed = join(app, "node_modules", dependency, "package.json");
      assert.equal(await realpath(installed), installed, `${dependency} must be installed inside the fixture`);
      const packed = await json(installed);
      assert.equal(packed.version, manifests.get(dependency).version);
      assert(!JSON.stringify(packed).includes("workspace:"), `${dependency} still has a workspace reference`);
    }
  }

  // Let the runner end the suite and stop its fixtures before the outer deadline.
  run(join(examples, "e2e"), "pnpm", ["exec", "playwright", "test", "examples.pw.ts", "dev-controls.pw.ts", "--global-timeout=780000"], {
    timeout: 840_000,
    env: { ...process.env, NODE_PATH: "", ITERBAR_PACKED_EXAMPLES_ROOT: temporaryRoot },
  });
} finally {
  await rm(temporaryRoot, { recursive: true, force: true });
}
