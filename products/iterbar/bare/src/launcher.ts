// The `iterbar` command of this package. It runs the Iterbar command line, @iterbar/cli, at exactly this package's
// version: a copy installed next to this package or in the caller's project is loaded into this same process (so it
// alone reads the terminal and stdin, which the MCP server talks over), else npm runs it as `npx @iterbar/cli@<version>`
// would. The launcher itself is @devroll/front-door-launcher, bundled into dist/launcher.js at build time, so this
// package depends on none of the CLI's packages and `import ... from "iterbar"` never installs them.
import { createLauncher } from "@devroll/front-door-launcher";

/** The package that holds the command line. */
export const CLI_PACKAGE = "@iterbar/cli";
/** Its command. */
export const CLI_BIN = "iterbar";
/** Set for the CLI npm runs, so a launcher npm runs in its place stops instead of starting npm again. */
export const LAUNCHED_ENV = "ITERBAR_LAUNCHER_VERSION";
/** The folder this command ran in, which the CLI npm runs goes back to (from 0.2.0 on). */
export const CWD_ENV = "ITERBAR_LAUNCHER_CWD";

/** Runs the `iterbar` command at the version in this package's manifest, `manifestUrl`. */
export const { run } = createLauncher({ cliPackage: CLI_PACKAGE, cliBin: CLI_BIN, launchedEnv: LAUNCHED_ENV, cwdEnv: CWD_ENV });
