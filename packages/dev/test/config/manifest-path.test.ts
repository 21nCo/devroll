import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findDevFnRoot, resolveDevFnManifestPath } from "../../src/config/index.js";
import { temporaryDirectories } from "../../test-support/temp-directories.mjs";

const tempDir = temporaryDirectories(afterEach);
const extensions = ["ts", "js", "mjs", "cjs", "json"];

describe("manifest discovery", () => {
  it("checks only the starting folder when ancestor discovery is disabled", async () => {
    const parent = tempDir("devfn-manifest-boundary-");
    const cwd = path.join(parent, "workspace");
    const parentManifest = path.join(parent, "devroll.config.json");
    const localManifest = path.join(cwd, "devfn.config.json");
    await mkdir(cwd);
    await writeFile(parentManifest, "");

    await expect(resolveDevFnManifestPath({ cwd })).resolves.toEqual({ root: parent, path: parentManifest });
    await expect(resolveDevFnManifestPath({ cwd, discoverAncestors: false }))
      .rejects.toMatchObject({ code: "DEVFN_CONFIG_NOT_FOUND" });

    await writeFile(localManifest, "");
    await expect(resolveDevFnManifestPath({ cwd, discoverAncestors: false }))
      .resolves.toEqual({ root: cwd, path: localManifest });
  });

  it.each(["devroll", "devfn"])("tries %s manifest extensions in order", async (name) => {
    const root = tempDir("devfn-manifest-order-");
    const manifests = extensions.map((ext) => path.join(root, `${name}.config.${ext}`));
    for (const manifest of [...manifests].reverse()) await writeFile(manifest, "");
    const warnings: string[] = [];
    for (const manifest of manifests) {
      await expect(resolveDevFnManifestPath({ cwd: root, stderr: (text) => warnings.push(text) }))
        .resolves.toEqual({ root, path: manifest });
      await rm(manifest);
    }
    expect(warnings).toEqual([]);
  });

  it.each([
    ["devroll.config.ts", "devfn.config.json"],
    ["devfn.config.ts", "devroll.config.json"],
  ])("finds the nearer %s before the ancestor's %s", async (near, far) => {
    const ancestor = tempDir("devfn-manifest-ancestor-");
    const root = path.join(ancestor, "project");
    const cwd = path.join(root, "nested");
    await mkdir(cwd, { recursive: true });
    await writeFile(path.join(ancestor, far), "");
    await writeFile(path.join(root, near), "");
    const warnings: string[] = [];
    await expect(resolveDevFnManifestPath({ cwd, stderr: (text) => warnings.push(text) }))
      .resolves.toEqual({ root, path: path.join(root, near) });
    await expect(findDevFnRoot(cwd)).resolves.toBe(root);
    expect(warnings).toEqual([]);
  });

  it("prefers a Devroll JSON manifest to a legacy TypeScript manifest in the same directory", async () => {
    const cwd = tempDir("devfn-manifest-both-");
    const preferred = "devroll.config.json";
    const legacy = "devfn.config.ts";
    await writeFile(path.join(cwd, preferred), "");
    await writeFile(path.join(cwd, legacy), "");
    const warnings: string[] = [];
    const stderr = (text: string) => warnings.push(text);
    await expect(resolveDevFnManifestPath({ cwd, stderr }))
      .resolves.toEqual({ root: cwd, path: path.join(cwd, preferred) });
    expect(warnings).toEqual([`Ignoring ${legacy} because ${preferred} takes precedence in the same directory.\n`]);

    warnings.length = 0;
    await expect(resolveDevFnManifestPath({ cwd, configPath: legacy, stderr }))
      .resolves.toEqual({ root: cwd, path: path.join(cwd, legacy) });
    await expect(resolveDevFnManifestPath({ cwd, configPath: "missing.json", stderr }))
      .rejects.toMatchObject({ code: "DEVFN_CONFIG_NOT_FOUND" });
    expect(warnings).toEqual([]);
  });
});
