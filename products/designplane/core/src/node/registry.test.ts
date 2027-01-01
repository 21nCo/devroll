import { chmod, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { writeRegistry } from "./registry.js";

vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, chmod: vi.fn(fs.chmod) };
});

it("publishes the registry with its final mode without a chmod on the destination", async () => {
  const root = await mkdtemp(join(tmpdir(), "designplane-registry-"));
  const file = join(root, "plugins.json");
  vi.mocked(chmod).mockRejectedValueOnce(new Error("chmod failed after publication"));
  try {
    await writeRegistry(file, { plugins: [] });
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ plugins: [] });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(chmod).not.toHaveBeenCalled();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
