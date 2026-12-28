import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const repository = fileURLToPath(new URL("../../../../", import.meta.url));
const turbo = join(dirname(createRequire(join(repository, "package.json")).resolve("turbo/package.json")), "bin", "turbo");

// The page is built from the web viewer's source files. In a small copy of the workspace, so no file of the repository
// is touched and nothing but the task's own inputs can change its hash.
it("builds and checks the types again after a change only in the web viewer's source", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "diffpanel-turbo-")));
  try {
    const write = (path: string, text: string) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    };
    const hashes = () => {
      const plan = JSON.parse(execFileSync(process.execPath, [turbo, "run", "build", "typecheck", "--filter=diffpanel-vscode", "--dry=json"], {
        cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, TURBO_TELEMETRY_DISABLED: "1", DO_NOT_TRACK: "1" },
      })) as { tasks: { task: string; hash: string }[] };
      return Object.fromEntries(plan.tasks.map(({ task, hash }) => [task, hash]));
    };
    write("package.json", JSON.stringify({ name: "fake-workspace", private: true, packageManager: "pnpm@11.16.0" }));
    write("pnpm-workspace.yaml", "packages:\n  - products/diffpanel/*\n");
    cpSync(join(repository, "turbo.json"), join(root, "turbo.json"));
    write("products/diffpanel/vscode/package.json", JSON.stringify({ name: "diffpanel-vscode", scripts: { build: "fake", typecheck: "fake" } }));
    cpSync(join(repository, "products/diffpanel/vscode/turbo.json"), join(root, "products/diffpanel/vscode/turbo.json"));
    write("products/diffpanel/web/src/evidence/pair.ts", "export const fake = 1;\n");

    const before = hashes();
    expect(Object.keys(before).sort()).toEqual(["build", "typecheck"]);
    expect(hashes()).toEqual(before);
    write("products/diffpanel/web/src/evidence/pair.ts", "export const fake = 2;\n");
    const after = hashes();
    expect(after.build).not.toBe(before.build);
    expect(after.typecheck).not.toBe(before.typecheck);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
