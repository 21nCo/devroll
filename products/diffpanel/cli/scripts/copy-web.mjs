// Copies the built review app (@diffpanel/web's dist/) into dist/web, which `diffpanel serve` serves.
// Runs after tsup, whose --clean empties dist/ first. Turbo builds @diffpanel/web before this package.
import { cp, rm, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const packageDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const source = join(dirname(createRequire(join(packageDir, "package.json")).resolve("@diffpanel/web/package.json")), "dist");
const target = join(packageDir, "dist", "web");

try {
  await stat(join(source, "index.html"));
} catch {
  console.error(`The review app is not built: ${join(source, "index.html")} is missing. Run \`pnpm --filter @diffpanel/web build\` first.`);
  process.exit(1);
}
await rm(target, { recursive: true, force: true });
await cp(source, target, { recursive: true });
