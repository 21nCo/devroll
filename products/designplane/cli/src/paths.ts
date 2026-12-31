import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// This file sits one level below the package root, built (dist/) or not (src/).
const packageRoot = fileURLToPath(new URL("../", import.meta.url));

/** This package's version, from its package.json. */
export function packageVersion(): string {
  try {
    const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as { version?: unknown };
    return typeof manifest.version === "string" ? manifest.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/** The command-line file agents and MCP configs run with node. */
export const cliFile = join(packageRoot, "dist", "cli.js");

/** The canvas app this package ships: `dist/web`, copied from @designplane/web by the build. */
export const webDirectory = join(packageRoot, "dist", "web");

/** Project templates for `designplane new`. */
export const templatesDirectory = join(packageRoot, "templates");

/** The agent skill bundled by the build. */
export const skillDirectory = join(packageRoot, "skills", "designplane");
