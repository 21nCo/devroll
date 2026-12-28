// The `iterbar` command of this package. It runs the Iterbar command line, @iterbar/cli, at exactly this package's
// version: the copy installed next to this package, else one npm fetches once into a folder of the user's own. It is
// loaded into this same process, so it alone reads the terminal and stdin, which the MCP server talks over. The launcher
// is @devroll/front-door-launcher, bundled into dist/launcher.js, so this package depends on none of the CLI's packages
// and `import ... from "iterbar"` never installs them.
import { createLauncher } from "@devroll/front-door-launcher";

/** The package that holds the command line. */
export const CLI_PACKAGE = "@iterbar/cli";
/** Its command. */
export const CLI_BIN = "iterbar";

/** Runs the `iterbar` command at the version in this package's manifest, `manifestUrl`. */
export const { run } = createLauncher({ cliPackage: CLI_PACKAGE, cliBin: CLI_BIN });
