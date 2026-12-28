import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const run = promisify(execFile);
const builtEntry = fileURLToPath(new URL("../../dist/cli/index.js", import.meta.url));

describe.skipIf(process.platform === "win32")("Dev executable entry point", () => {
  it("runs through an executable symlink from outside the package and reads its own version", async () => {
    const { name, version } = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
    expect(name).toBe("@devroll/dev");
    const binDir = await mkdtemp(path.join(tmpdir(), "devfn-bin-"));
    try {
      const link = path.join(binDir, "devfn");
      await symlink(builtEntry, link);
      const options = { cwd: binDir, timeout: 20_000 };
      const help = await run(link, ["--help"], options);
      expect(help.stdout).toContain("Usage: devfn <command> [options]");
      expect(help.stderr).toBe("");
      const result = await run(link, ["--version", "--json"], options);
      expect(JSON.parse(result.stdout)).toEqual({ ok: true, version });
      expect(result.stderr).toBe("");
    } finally {
      await rm(binDir, { recursive: true, force: true });
    }
  }, 60_000);
});
