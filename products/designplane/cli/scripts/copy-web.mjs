// Copies the built canvas app (@designplane/web's dist/) into dist/web, which the daemon serves at "/".
// Runs after tsup, whose clean step empties dist/ first. Turbo builds @designplane/web before this package.
import { cp, rm, stat } from "node:fs/promises";

const source = new URL("../../web/dist/", import.meta.url);
const target = new URL("../dist/web/", import.meta.url);

try {
  await stat(new URL("index.html", source));
} catch {
  console.error("The canvas app is not built: products/designplane/web/dist/index.html is missing. Run `pnpm --filter @designplane/web build` first.");
  process.exit(1);
}
await rm(target, { recursive: true, force: true });
await cp(source, target, { recursive: true });
