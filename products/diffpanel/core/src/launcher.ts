// The `diffpanel` command of this package. It runs the Diffpanel command line, @diffpanel/cli, at exactly this
// package's version, in this same process: the copy installed next to this package, else one npm fetches once into a
// folder of the user's own. The launcher is @devroll/front-door-launcher, bundled into dist/launcher.js at build time, so
// this package depends on none of the CLI's packages and `import ... from "diffpanel"` never installs them.
import { execFileSync } from "node:child_process";
import { createLauncher } from "@devroll/front-door-launcher";

/** The package that holds the command line. */
export const CLI_PACKAGE = "@diffpanel/cli";
/** Its command. */
export const CLI_BIN = "diffpanel";
/** The packages below it that need their install script: the review store's SQLite is a native module. */
export const BUILD_PACKAGES = ["better-sqlite3"];

/** Check the binding in a separate process so it exits before the launcher moves the staged files. */
function verifyStorageBuild(cliFile: string, env: NodeJS.ProcessEnv): void {
  execFileSync(process.execPath, ["--input-type=module", "--eval", `
    import { createRequire } from "node:module";
    const cli = createRequire(process.argv[1]);
    const storage = createRequire(cli.resolve("@diffpanel/storage"));
    const Database = storage("better-sqlite3");
    const database = new Database(":memory:");
    database.prepare("SELECT 1").get();
    database.close();
  `, cliFile], { env, stdio: ["ignore", "ignore", "inherit"], timeout: 15_000 });
}

/** Runs the `diffpanel` command at the version in this package's manifest, `manifestUrl`. */
export const { run } = createLauncher({
  cliPackage: CLI_PACKAGE, cliBin: CLI_BIN, buildPackages: BUILD_PACKAGES, verifyInstall: verifyStorageBuild,
});
