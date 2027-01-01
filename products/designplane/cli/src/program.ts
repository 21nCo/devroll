import { mkdir, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { commandsFromMcpRegistry } from "@clifn/core/mcp";
import { runAction } from "@clifn/core/runner";
import { DATA_DIRECTORY } from "@designplane/core";
import { Command, CommanderError, InvalidArgumentError } from "commander";
import { runAgents } from "./commands/agents.js";
import { runCheck } from "./commands/check.js";
import { runDev } from "./commands/dev.js";
import { runInit } from "./commands/init.js";
import { runMcp } from "./commands/mcp.js";
import { runNew } from "./commands/new.js";
import { runPluginAdd, runPluginList, runPluginOff, runPluginRemove, terminalQuestion, withPlainMessages, type AskPerson } from "./commands/plugin.js";
import { rememberProject, runProjects } from "./commands/projects.js";
import { resolveProjectRoot, UsageError, type CommandResult } from "./commands/shared.js";
import type { DaemonClient } from "./daemon-client.js";
import { packageVersion } from "./paths.js";
import { createDesignplaneToolHost, designplaneDaemonClient } from "./tools.js";

export interface ProgramIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly cwd: string;
  /** Asks the person at the terminal, or null without one. Left out, it is this process's own terminal. */
  readonly ask?: AskPerson | null;
}

const processIo = (): ProgramIo => ({
  stdout: (text) => void process.stdout.write(text),
  stderr: (text) => void process.stderr.write(text),
  cwd: process.cwd(),
});

interface Globals {
  readonly json?: boolean;
  readonly project?: string;
}

type ToolResult = Awaited<ReturnType<ReturnType<typeof createDesignplaneToolHost>["call"]>>;

function integer(min: number, max: number) {
  return (value: string): number => {
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < min || parsed > max) throw new InvalidArgumentError(`Expected a whole number from ${min} to ${max}.`);
    return parsed;
  };
}

function widthList(value: string): number[] {
  return value.split(",").map((part) => integer(240, 3840)(part.trim()));
}

function collectVariant(value: string, previous: Record<string, string> = {}): Record<string, string> {
  const [slot, variant] = value.split(":");
  if (!slot || !variant) throw new InvalidArgumentError("Expected <slot>:<variant>.");
  return { ...previous, [slot]: variant };
}

/** The structured content of a tool result, or a thrown error carrying the tool's own message. */
function unwrap(result: ToolResult): Record<string, unknown> {
  const structured = (result.structuredContent ?? {}) as Record<string, unknown>;
  if (result.isError) {
    const error = structured.error as { code?: string; message?: string } | undefined;
    throw new Error(error?.message ? `${error.code ?? "error"}: ${error.message}` : "The tool failed.");
  }
  return structured;
}

/**
 * Builds the `designplane` program and runs it on `argv` (without the node and script entries). Resolves with the exit
 * code: 0, 1 for a failure, 2 for a mistake in how the command was called.
 */
export async function main(argv: readonly string[], io: ProgramIo = processIo()): Promise<number> {
  let exitCode: number | undefined;
  const program = new Command("designplane")
    .description("Designplane: a canvas of live frames for your project, with a chat that drives your local coding agent.")
    .version(packageVersion(), "-v, --version")
    .option("--json", "Print one JSON result document instead of text")
    .option("--project <directory>", "The project to work on (default: the current directory)")
    .configureOutput({ writeOut: io.stdout, writeErr: io.stderr })
    .showHelpAfterError("Run \"designplane --help\" for the commands.")
    .exitOverride();

  const globals = (): Globals => program.opts<Globals>();
  const projectRoot = () => resolveProjectRoot(globals().project, io.cwd);

  /** Runs a finite command through the shared runner, which owns `--json` and error output. */
  const finite = async (action: () => Promise<CommandResult>): Promise<void> => {
    const json = globals().json === true;
    let usage = false;
    const code = await runAction(async () => {
      try {
        const result = await action();
        if (!json) for (const line of result.lines) io.stdout(`${line}\n`);
        return { exitCode: result.exitCode, data: result.data };
      } catch (error) {
        usage = error instanceof UsageError;
        throw error;
      }
    }, undefined, { mode: json ? "json" : "text", jsonStyle: "document", stdout: io.stdout, stderr: io.stderr, cwd: io.cwd });
    exitCode = usage ? 2 : code;
  };

  program.command("dev")
    .description("Start the canvas: the daemon, and the project's dev server when none is running.")
    .option("--no-server", "Do not start the project's dev server")
    .option("--port <port>", "Port for the daemon (default: a free port)", integer(1, 65535))
    .option("--open", "Open the canvas in the browser")
    .action(async (options: { server: boolean; port?: number; open?: boolean }) => {
      const json = globals().json === true;
      try {
        exitCode = await runDev({
          projectRoot: await projectRoot(),
          server: options.server,
          ...(options.port === undefined ? {} : { port: options.port }),
          open: options.open === true,
          report: (message, data) => io.stdout(json ? `${JSON.stringify({ message, ...data })}\n` : `${message}\n`),
        });
      } catch (error) {
        io.stderr(`designplane dev: ${(error as Error).message}\n`);
        exitCode = error instanceof UsageError ? 2 : 1;
      }
    });

  program.command("new")
    .description("Create a new project with a sample frame in ~/Designplane/<name>.")
    .argument("<name>", "Project name")
    .option("--dir <directory>", "Create the project here instead")
    .option("--react", "React instead of Svelte")
    .action((name: string, options: { dir?: string; react?: boolean }) =>
      finite(async () => {
        const created = await runNew({ name, cwd: io.cwd, ...(options.dir === undefined ? {} : { dir: options.dir }), react: options.react === true });
        await rememberProject((created.data as { directory: string }).directory, { name });
        return created;
      }));

  program.command("init")
    .description("Set an existing Vite project up: plugin, frames directory, MCP server, skill.")
    .option("--dry-run", "Print what would change without writing anything")
    .action((options: { dryRun?: boolean }) =>
      finite(async () => {
        const root = await projectRoot();
        const result = await runInit({ projectRoot: root, dryRun: options.dryRun === true });
        if (options.dryRun !== true) await rememberProject(root);
        return result;
      }));

  program.command("mcp")
    .description("Run the MCP server on stdin and stdout for a coding agent.")
    .action(async () => {
      try {
        exitCode = await runMcp(await projectRoot());
      } catch (error) {
        io.stderr(`designplane mcp: ${(error as Error).message}\n`);
        exitCode = error instanceof UsageError ? 2 : 1;
      }
    });

  program.command("check")
    .description("Fail (exit code 1) while a Variants slot is undecided or the app depends on frames.")
    .action(() => finite(async () => runCheck(await projectRoot())));

  program.command("projects")
    .description("List every Designplane project on this machine, with whether it runs and its canvas address.")
    .action(() => finite(async () => runProjects({ currentRoot: await projectRoot().catch(() => null) })));

  // Beside the tools and not among them: an agent's tools and the daemon have no way to add or switch on a plugin.
  const plugins = program.command("plugin").description("Add, switch off, remove or list the plugins that show this project's pictures in more places (experimental).");
  const pluginCommand = (run: () => Promise<CommandResult>) => finite(() => withPlainMessages(run));
  plugins.command("add")
    .description("Check a plugin, show what it is and ask. Only a typed yes adds it, for this project only.")
    .argument("<folder>", "The plugin's folder, with its plugin.json")
    .action((folder: string) => pluginCommand(async () => runPluginAdd({
      folder, cwd: io.cwd, projectRoot: await projectRoot(), ask: io.ask === undefined ? terminalQuestion() : io.ask, show: (line) => io.stderr(`${line}\n`),
    })));
  plugins.command("off")
    .description("Switch a plugin off for this project. Pictures and comments stay.")
    .argument("<name>", "The plugin's name")
    .action((name: string) => pluginCommand(async () => runPluginOff(name, { projectRoot: await projectRoot() })));
  plugins.command("remove")
    .description("Delete a plugin's copy, for every project. Pictures and comments stay.")
    .argument("<name>", "The plugin's name")
    .action((name: string) => pluginCommand(() => runPluginRemove(name)));
  plugins.command("list")
    .description("List the plugins, those that are on for this project first.")
    .action(() => pluginCommand(async () => runPluginList({ projectRoot: await projectRoot() })));

  program.command("agents")
    .description("List the agents the chat can run, with the adapters loaded from ~/.config/devroll/adapters.json.")
    .option("--file <path>", "Read this adapters file instead")
    .action((options: { file?: string }) => finite(() => runAgents(options.file === undefined ? {} : { file: options.file })));

  // The tools find the project when they run: commands are registered before the arguments are parsed.
  let client: DaemonClient | undefined;
  const lazyRoot = () => realpathSync(resolve(io.cwd, globals().project ?? "."));
  const lazyClient = new Proxy({} as DaemonClient, {
    get: (_target, key) => Reflect.get((client ??= designplaneDaemonClient(lazyRoot())), key) as unknown,
  });
  const host = createDesignplaneToolHost("", lazyClient, { currentRoot: lazyRoot });

  const tool = program.command("tool").description("Call one Designplane tool, as an agent does over MCP.");
  commandsFromMcpRegistry(host.registry, {
    program: tool,
    runnerOptions: { stdout: io.stdout, stderr: io.stderr, cwd: io.cwd },
    call: (name, args) => host.call(name, args),
    async writeImage(image, { name }) {
      const directory = join(lazyRoot(), DATA_DIRECTORY, "screenshots");
      await mkdir(directory, { recursive: true });
      const path = join(directory, `${name}-${Date.now()}-${image.index}.png`);
      await writeFile(path, Buffer.from(image.data, "base64"));
      return path;
    },
  });

  program.command("frames")
    .description("List the project's frames.")
    .action(() => finite(async () => {
      const data = unwrap(await host.call("list_frames", {}));
      const frames = data.frames as { id: string; framework: string; filePath: string }[];
      return { exitCode: 0, data, lines: frames.length > 0 ? frames.map((frame) => `${frame.id}\t${frame.framework}\t${frame.filePath}`) : ["No frames yet."] };
    }));

  program.command("screenshot")
    .description("Save screenshots of a frame or an app path.")
    .argument("<id>", "Frame id, route tile id, or a path such as /pricing")
    .option("--widths <list>", "Comma-separated widths, for example 390,768,1440", widthList)
    .option("--variant <slot:variant>", "Variant to show for a slot (repeatable)", collectVariant)
    .option("--out <directory>", "Where to write the images (default: .designplane/screenshots)")
    .option("--no-full-page", "Capture only the first 900 px")
    .action((id: string, options: { widths?: number[]; variant?: Record<string, string>; out?: string; fullPage: boolean }) => finite(async () => {
      const result = await host.call("screenshot_frame", {
        id,
        fullPage: options.fullPage,
        ...(options.widths ? { widths: options.widths } : {}),
        ...(options.variant ? { variants: options.variant } : {}),
      });
      const data = unwrap(result);
      if (typeof data.unavailableReason === "string") return { exitCode: 1, data, lines: [data.unavailableReason] };
      const directory = options.out === undefined ? join(lazyRoot(), DATA_DIRECTORY, "screenshots") : resolve(io.cwd, options.out);
      await mkdir(directory, { recursive: true });
      const taken = data.widths as number[];
      const files: string[] = [];
      for (const [index, block] of result.content.filter((entry) => entry.type === "image").entries()) {
        const file = join(directory, `${id.replace(/[^a-z0-9-]+/gi, "-").replace(/^-+|-+$/g, "") || "page"}-${taken[index] ?? index}.png`);
        await writeFile(file, Buffer.from((block as { data: string }).data, "base64"));
        files.push(file);
      }
      return { exitCode: 0, data: { ...data, files }, lines: files };
    }));

  program.command("promote")
    .description("Move a finished frame into the app.")
    .argument("<id>", "Frame id")
    .argument("<to>", "Project-relative target file, or a folder ending with /")
    .option("--overwrite", "Replace an existing file")
    .action((id: string, to: string, options: { overwrite?: boolean }) => finite(async () => {
      const data = unwrap(await host.call("promote_frame", { id, to, ...(options.overwrite ? { overwrite: true } : {}) }));
      return { exitCode: 0, data, lines: [`Promoted ${String(data.from)} to ${String(data.to)}. Import it where it belongs in the app.`] };
    }));

  const before = process.exitCode;
  process.exitCode = undefined;
  try {
    await program.parseAsync([...argv], { from: "user" });
  } catch (error) {
    if (!(error instanceof CommanderError)) throw error;
    // Help and the version are answers, not failures; anything else commander refuses is a usage error.
    return error.exitCode === 0 ? 0 : 2;
  } finally {
    // Generated tool commands report through process.exitCode.
    if (exitCode === undefined && typeof process.exitCode === "number") exitCode = process.exitCode;
    process.exitCode = before;
  }
  return exitCode ?? 0;
}
