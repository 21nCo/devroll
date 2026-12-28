import { existsSync } from "node:fs";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";

/**
 * Settings for a front door's command that is expected to run the CLI installed next to it: an `npm` first on PATH that
 * fails, and an empty data folder, so a launcher that misses the installed CLI neither fetches one nor runs a copy it
 * fetched before. `used` tells whether the launcher tried to.
 */
export async function failingNpm(folder, env = process.env) {
  const marker = join(folder, "npm-called");
  const data = join(folder, "data");
  // As Node.js installs npm: a link to npm-cli.js, or on Windows npm.cmd with npm-cli.js in node_modules beside it.
  const bin = join(folder, "bin");
  const npmCli = join(bin, "node_modules", "npm", "bin", "npm-cli.js");
  await mkdir(dirname(npmCli), { recursive: true });
  await writeFile(join(dirname(npmCli), "package.json"), JSON.stringify({ type: "commonjs" }));
  await writeFile(npmCli, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "");\nprocess.stderr.write("The launcher tried to fetch the CLI.\\n");\nprocess.exit(97);\n`);
  if (process.platform === "win32") await writeFile(join(bin, "npm.cmd"), "@exit /b 97\r\n");
  else await symlink(npmCli, join(bin, "npm"));
  return {
    env: { ...env, PATH: `${bin}${delimiter}${env.PATH ?? ""}`, XDG_DATA_HOME: data, LOCALAPPDATA: data },
    used: () => existsSync(marker) || existsSync(data),
  };
}
