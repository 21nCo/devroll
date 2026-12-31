// The `designplane` command of this package. It runs the Designplane command line, @designplane/cli, at exactly this
// package's version: a copy installed next to this package or in the caller's project is loaded into this same
// process; otherwise npm resolves the exact CLI and the launcher starts it. The launcher is
// @devroll/front-door-launcher, bundled into dist/launcher.js, so importing "designplane" never installs the CLI.
import { createLauncher, type LauncherConfig } from "@devroll/front-door-launcher";

export const LAUNCHER: LauncherConfig = {
  cliPackage: "@designplane/cli",
  cliBin: "designplane",
};

/** Runs the `designplane` command at the version in this package's manifest, `manifestUrl`. */
export const { run } = createLauncher(LAUNCHER);
