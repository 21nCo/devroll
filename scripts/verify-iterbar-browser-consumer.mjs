import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";

// Called after the example apps’ browser tests have built the packages.
const root = resolve(import.meta.dirname, "..");
const examples = join(root, "products/iterbar/examples");
const temporaryRoot = await mkdtemp(join(await realpath(tmpdir()), "iterbar-browser-consumer-"));
const run = (cwd, executable, args, options = {}) =>
  execFileSync(executable, args, { cwd, timeout: 240_000, stdio: "inherit", ...options });
const json = async (file) => JSON.parse(await readFile(file, "utf8"));
const packageNames = ["core", "cli", "variants", "bar", "vite", "react", "svelte"];

try {
  const packs = join(temporaryRoot, "packs");
  await mkdir(packs);
  const tarballs = new Map();
  const manifests = new Map();
  for (const name of packageNames) {
    const directory = join(root, "products/iterbar", name);
    const manifest = await json(join(directory, "package.json"));
    const workspaceReferences = JSON.stringify(manifest).includes('"workspace:');
    const executable = workspaceReferences ? "pnpm" : "npm";
    const output = run(directory, executable, ["pack", "--json", "--pack-destination", packs], {
      encoding: "utf8", stdio: ["ignore", "pipe", "inherit"],
    });
    const result = JSON.parse(output);
    tarballs.set(manifest.name, join(packs, basename(workspaceReferences ? result.filename : result[0].filename)));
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
        manifest[field][dependency] = `file:${tarballs.get(dependency)}`;
        packages.add(dependency);
      }
    }
    for (const dependency of packages) {
      for (const [child, range] of Object.entries(manifests.get(dependency).dependencies ?? {})) {
        if (!range.startsWith("workspace:")) continue;
        assert(tarballs.has(child), `Missing a tarball for ${child}`);
        packages.add(child);
      }
    }
    await writeFile(join(app, "package.json"), JSON.stringify(manifest));
    if (name === "vite-react") {
      const config = await json(join(app, "tsconfig.json"));
      config.extends = "./tsconfig.base.json";
      await writeFile(join(app, "tsconfig.json"), JSON.stringify(config));
      await cp(join(root, "tsconfig.base.json"), join(app, "tsconfig.base.json"));
    }
    // Give npm the local tarball for each exact workspace pin. Ignore lifecycle scripts on install.
    run(app, "npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--package-lock=false",
      ...[...packages].map((dependency) => tarballs.get(dependency))], {
      env: { ...process.env, NODE_PATH: "" },
    });
    for (const dependency of packages) {
      const installed = join(app, "node_modules", dependency, "package.json");
      assert.equal(await realpath(installed), installed, `${dependency} must be installed inside the fixture`);
      const packed = await json(installed);
      assert.equal(packed.version, manifests.get(dependency).version);
      assert(!JSON.stringify(packed).includes("workspace:"), `${dependency} still has a workspace reference`);
    }
  }

  // Let the runner end the suite and stop its fixtures before the outer deadline.
  run(join(examples, "e2e"), "pnpm", ["exec", "playwright", "test", "examples.pw.ts", "--global-timeout=780000"], {
    timeout: 840_000,
    env: { ...process.env, NODE_PATH: "", ITERBAR_PACKED_EXAMPLES_ROOT: temporaryRoot },
  });
} finally {
  await rm(temporaryRoot, { recursive: true, force: true });
}
