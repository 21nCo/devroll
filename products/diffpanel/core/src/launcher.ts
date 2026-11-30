// The `diffpanel` command of this package. It runs the Diffpanel command line, @diffpanel/cli, at exactly this
// package's version: a copy installed next to this package or in the caller's project is loaded into this same
// process, else npm runs it as `npx @diffpanel/cli@<version>` would. The launcher itself is
// @devroll/front-door-launcher, bundled into dist/launcher.js at build time, so this package depends on none of the
// CLI's packages and `import ... from "diffpanel"` never installs them.
import { createLauncher } from "@devroll/front-door-launcher";

/** The package that holds the command line. */
export const CLI_PACKAGE = "@diffpanel/cli";
/** Its command. */
export const CLI_BIN = "diffpanel";
/** Set for the CLI npm runs, so a launcher npm runs in its place stops instead of starting npm again. */
export const LAUNCHED_ENV = "DIFFPANEL_LAUNCHER_VERSION";
/** The folder this command ran in, which the CLI npm runs goes back to (from 0.0.4 on). */
export const CWD_ENV = "DIFFPANEL_LAUNCHER_CWD";

/** Runs the `diffpanel` command at the version in this package's manifest, `manifestUrl`. */
export const { run } = createLauncher({ cliPackage: CLI_PACKAGE, cliBin: CLI_BIN, launchedEnv: LAUNCHED_ENV, cwdEnv: CWD_ENV });
