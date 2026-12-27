import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { guardDirectory } from "../../test-support/leak-guard.mjs";

export async function prepareProcessModules(prefix: string): Promise<string> {
  const packageDir = fileURLToPath(new URL("../..", import.meta.url));
  const cache = path.join(packageDir, "node_modules", ".cache");
  await mkdir(cache, { recursive: true });
  const dir = await mkdtemp(path.join(cache, prefix));
  try {
    guardDirectory(dir);
    await writeFile(path.join(dir, "package.json"), '{ "type": "module" }');
    for (const module of ["processes", "config"]) {
      await mkdir(path.join(dir, module));
      for (const name of await readdir(path.join(packageDir, "src", module))) {
        if (!name.endsWith(".ts")) continue;
        const source = await readFile(path.join(packageDir, "src", module, name), "utf8");
        const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
        await writeFile(path.join(dir, module, name.replace(/\.ts$/, ".js")), outputText);
      }
    }
    return dir;
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}
