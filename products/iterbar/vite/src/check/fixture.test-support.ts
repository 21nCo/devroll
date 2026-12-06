import { mkdir, mkdtemp, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// Test support for the check's fixtures: each is a small app in a temporary folder.

/** A new temporary app folder whose `node_modules` is this package's, so it resolves React, Svelte and their Vite plugins. */
export async function fixtureRoot(prefix: string): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  await symlink(join(import.meta.dirname, "..", "..", "node_modules"), join(root, "node_modules"), "dir");
  return root;
}

/** Writes each file, by its path in `root`, making its folders. */
export async function writeFixture(root: string, files: Record<string, string>): Promise<void> {
  for (const [name, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), text);
  }
}
