import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const CHECK_USAGE = `Usage: iterbar check [--root <directory>] [--config <file>] [--mode <mode>]

Builds the app as "vite build" does, with the Iterbar Vite plugin recording every Variants slot, and
fails (exit code 1) while any slot still has more than one variant, so CI can block it. A slot whose
variants are not written out as an object literal counts as more than one. It also fails, naming the
file, while any output file still contains the @iterbar/controls dev controls registry. The build
writes its usual output.

Options:
  --root <directory>  The app's directory, where @iterbar/vite is installed and its Vite config is
                      (default: the current directory); the config's own root applies
  --config <file>     Its Vite config file (default: vite.config.* in that directory)
  --mode <mode>       The Vite mode (default: production)
  -h, --help          Show this help

Use --option=value for a value that starts with "-", for example --config=-vite.config.ts.
`;

export interface CheckCommandIo {
  readonly stdout: Pick<NodeJS.WritableStream, "write">;
  readonly stderr: Pick<NodeJS.WritableStream, "write">;
}

/** What `@iterbar/vite/check` exports, as far as the command uses it. */
export interface ViteCheckModule {
  readonly runCheck: (options: { configFile?: string; mode?: string }) => Promise<{ passed: boolean; report: string }>;
}

/** Loads `@iterbar/vite/check` as the app at `root` resolves it, so the check runs the app's own Vite and plugin. */
export type CheckLoader = (root: string) => Promise<ViteCheckModule>;

interface ParsedArgs {
  readonly help: boolean;
  readonly root?: string;
  readonly config?: string;
  readonly mode?: string;
}

const OPTIONS = { "--root": "root", "--config": "config", "--mode": "mode" } as const;

function parseArgs(args: readonly string[]): ParsedArgs {
  const parsed: { help: boolean; root?: string; config?: string; mode?: string } = { help: false };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string;
    if (arg === "-h" || arg === "--help") return { help: true };
    const equals = arg.indexOf("=");
    const flag = (equals === -1 ? arg : arg.slice(0, equals)) as keyof typeof OPTIONS;
    const field = Object.hasOwn(OPTIONS, flag) ? OPTIONS[flag] : undefined;
    if (field === undefined) throw new Error(`Unknown argument ${JSON.stringify(arg)}`);
    let value: string | undefined;
    if (equals === -1) {
      index += 1;
      value = args[index];
      if (value === "-h" || value === "--help") return { help: true };
    } else value = arg.slice(equals + 1);
    if (!value) throw new Error(`${flag} needs a value`);
    if (equals === -1 && value.startsWith("-") && value !== "-") {
      throw new Error(`${flag} needs a value (use ${flag}=<value> for one that starts with "-")`);
    }
    if (parsed[field] !== undefined) throw new Error(`${flag} was given more than once`);
    parsed[field] = value;
  }
  return parsed;
}

/** The app's own `@iterbar/vite/check`: the CLI does not bundle Vite, and the check must use the app's. */
export const loadViteCheck: CheckLoader = async (root) => {
  const require = createRequire(join(root, "package.json"));
  let file: string;
  try {
    file = require.resolve("@iterbar/vite/check");
  } catch {
    throw new Error(`@iterbar/vite with "iterbar check" support is not installed in ${root}. Install it (npm install -D @iterbar/vite) and add iterbar() to the Vite config.`);
  }
  const module = await import(pathToFileURL(file).href) as Partial<ViteCheckModule>;
  if (typeof module.runCheck !== "function") throw new Error(`The @iterbar/vite installed in ${root} has no check; update it.`);
  return module as ViteCheckModule;
};

/**
 * `iterbar check`: resolves with 0 when every Variants slot of the app has a single variant, 1 when one has more
 * (or cannot be read, or the check could not run), and 2 for invalid arguments.
 */
export async function runCheckCommand(
  args: readonly string[], io: CheckCommandIo = process, load: CheckLoader = loadViteCheck,
): Promise<number> {
  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(args);
  } catch (error) {
    io.stderr.write(`iterbar check: ${(error as Error).message}\n\n${CHECK_USAGE}`);
    return 2;
  }
  if (parsed.help) {
    io.stdout.write(CHECK_USAGE);
    return 0;
  }
  const root = resolve(parsed.root ?? process.cwd());
  const configFile = parsed.config === undefined ? undefined : resolve(parsed.config);
  const cwd = process.cwd();
  try {
    const check = await load(root);
    // The build runs as `vite build` in the app's directory: Vite finds its config there and applies the config's root,
    // and frameworks such as SvelteKit read their own config from the current directory.
    process.chdir(root);
    const result = await check.runCheck({
      ...(configFile === undefined ? {} : { configFile }),
      ...(parsed.mode === undefined ? {} : { mode: parsed.mode }),
    });
    (result.passed ? io.stdout : io.stderr).write(result.report);
    return result.passed ? 0 : 1;
  } catch (error) {
    io.stderr.write(`iterbar check failed: ${(error as Error).message}\n`);
    return 1;
  } finally {
    process.chdir(cwd);
  }
}
