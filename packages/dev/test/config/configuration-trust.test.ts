import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import {
  configDigest, configurationTrustMessage, defaultStateDir, isProjectDigestTrusted, isProjectTrusted, readTrustedManifest, trustProject,
} from "../../src/config/index.js";

it("records the checked digest without reading later contents and binds it to the workspace", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "devroll-trust-digest-"));
  try {
    const stateDir = defaultStateDir({ XDG_STATE_HOME: path.join(root, "state") });
    const file = path.join(root, "probe.config.ts");
    await writeFile(file, "export default {};");
    const checked = await configDigest(file);
    await writeFile(file, 'export default { projectName: "edited" };');
    await trustProject(root, file, stateDir, checked);
    expect(await isProjectDigestTrusted(root, file, checked, stateDir)).toBe(true);
    expect(await isProjectDigestTrusted(path.dirname(root), file, checked, stateDir)).toBe(false);
    expect(await isProjectTrusted(root, file, stateDir)).toBe(false);
    await expect(readTrustedManifest(root, file, stateDir)).rejects.toThrow("manifest is not trusted");
    await writeFile(file, "export default {};");
    await expect(readTrustedManifest(root, file, stateDir)).resolves.toMatchObject({ digest: checked });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("keeps the last two trusted versions only when asked", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "devroll-trust-versions-"));
  try {
    const file = path.join(root, "panel.json");
    const trusted = async () => await Promise.all(["a", "b", "c"].map((digest) => isProjectDigestTrusted(root, file, digest, root)));
    for (const digest of ["a", "b", "b"]) await trustProject(root, file, root, digest, { keepPrevious: true });
    expect(await trusted()).toEqual([true, true, false]);
    await trustProject(root, file, root, "c", { keepPrevious: true });
    expect(await trusted()).toEqual([false, true, true]);
    await trustProject(root, file, root, "a");
    expect(await trusted()).toEqual([true, false, false]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("quotes shell-sensitive paths in the suggested command", () => {
  const root = path.resolve("test workspace");
  const file = path.join(root, "config folder", "project's config.ts");
  expect(configurationTrustMessage(root, [{ path: file }])).toBe(
    `Agent tools cannot use config folder/project's config.ts until you trust it: project configuration can run code on this computer. Review the file, then run in ${root}: devroll mcp trust 'config folder/project'\\''s config.ts'`,
  );
});
