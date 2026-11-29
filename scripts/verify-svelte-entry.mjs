// Imports the installed @iterbar/svelte by its package name, the way an app does, in a consumer directory where it and
// its svelte peer are installed: node --conditions=svelte follows the packed export map, and a load hook compiles each
// .svelte module it reaches with that consumer's svelte compiler. So a broken export map, a missing file or an import
// that doesn't resolve fails here, not only a component that doesn't compile.
//
// Usage: node scripts/verify-svelte-entry.mjs <consumer directory>
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const consumer = resolve(process.argv[2] ?? ".");
// Inside the consumer, so bare imports resolve from its node_modules; removed afterwards.
const directory = await mkdtemp(join(consumer, ".verify-svelte-"));

const hooks = String.raw`
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

let compile;

export async function initialize({ consumer }) {
  const compiler = await import(pathToFileURL(createRequire(consumer + "/package.json").resolve("svelte/compiler")).href);
  compile = compiler.compile ?? compiler.default.compile;
}

export async function load(url, context, nextLoad) {
  if (!url.endsWith(".svelte")) return nextLoad(url, context);
  const filename = fileURLToPath(url);
  const { js } = compile(await readFile(filename, "utf8"), { filename, generate: "server" });
  return { format: "module", source: js.code, shortCircuit: true };
}
`;

const register = String.raw`
import { register } from "node:module";
register(new URL("./hooks.mjs", import.meta.url), { data: { consumer: ${JSON.stringify(consumer)} } });
`;

const entry = String.raw`
import assert from "node:assert/strict";
import { Variants, VariantsProvider } from "@iterbar/svelte";
assert.equal(typeof Variants, "function", "@iterbar/svelte must export the Variants component");
assert.equal(typeof VariantsProvider, "function", "@iterbar/svelte must export the VariantsProvider component");
`;

try {
  await writeFile(join(directory, "hooks.mjs"), hooks);
  await writeFile(join(directory, "register.mjs"), register);
  await writeFile(join(directory, "entry.mjs"), entry);
  execFileSync(process.execPath, ["--conditions=svelte", "--import", pathToFileURL(join(directory, "register.mjs")).href, join(directory, "entry.mjs")], {
    cwd: consumer,
    stdio: "inherit",
  });
  process.stdout.write("@iterbar/svelte loads by its package name.\n");
} finally {
  await rm(directory, { recursive: true, force: true });
}
