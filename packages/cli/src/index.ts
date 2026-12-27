import { readFileSync } from "node:fs";
import { tools } from "./catalog.js";
import type { CommandContext, GroupLoader, GroupName } from "./contracts.js";
import { commandHelp, help } from "./help.js";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  version: string;
};

const groups: Readonly<Record<GroupName, GroupLoader>> = {
  dev: async () => (await import("./groups/dev.js")).group,
  probe: async () => (await import("./groups/probe.js")).group,
  review: async () => (await import("./groups/review.js")).group,
};

export async function run(argv: readonly string[], context?: Partial<CommandContext>): Promise<number> {
  const io: CommandContext = {
    cwd: context?.cwd ?? process.cwd(),
    env: context?.env ?? process.env,
    stdout: context?.stdout ?? process.stdout,
    stderr: context?.stderr ?? process.stderr,
    signal: context?.signal,
  };
  const [command = "help", ...args] = argv;
  const separator = argv.indexOf("--");
  const json = (separator === -1 ? argv : argv.slice(0, separator)).includes("--json");
  const error = (code: string, message: string): number => {
    io.stderr.write(json ? `${JSON.stringify({ ok: false, error: { code, message } })}\n` : `${message}\n`);
    return 1;
  };

  try {
    if (command === "dev" || command === "probe" || command === "review") {
      return await (await groups[command]()).run(args, io);
    }
    if (["up", "down", "ps", "logs", "doctor"].includes(command)) {
      return await (await groups.dev()).run([command === "ps" ? "status" : command, ...args], io);
    }

    if (command === "mcp") {
      if (args[0] === "trust") {
        const files = args.slice(1);
        if (files.length === 1 && files[0] === "--help") {
          io.stdout.write(commandHelp.mcpTrust);
          return 0;
        }
        if (files.length === 0 || files.some(file => file.startsWith("-"))) {
          return error("DEVROLL_INVALID_ARGUMENTS", commandHelp.mcpTrust.trimEnd());
        }
        return await (await import("./mcp-trust.js")).recordMcpTrust(files, io);
      }

      if (args.length === 1 && args[0] === "--help") {
        io.stdout.write(commandHelp.mcp);
        return 0;
      }
      if (args.length > 1 || (args.length === 1 && args[0] !== "--stdio")) {
        return error("DEVROLL_INVALID_ARGUMENTS", commandHelp.mcp.trimEnd());
      }
      return await (await import("./mcp.js")).serveMcp(io, version);
    }

    switch (command) {
      case "help":
      case "--help":
      case "version":
      case "--version":
      case "list": {
        const isHelp = command === "help" || command === "--help";
        const isList = command === "list";
        if ((command === "help" || command === "version" || command === "list") && args.length === 1 && args[0] === "--help") {
          io.stdout.write(commandHelp[command]);
          return 0;
        }
        if (args.length > 1 || (args.length === 1 && args[0] !== "--json")) {
          return error("DEVROLL_INVALID_ARGUMENTS", `Invalid arguments for devroll ${command}.`);
        }
        const payload = isHelp ? { help: help(version) } : isList ? { tools } : { version };
        const plain = isHelp ? help(version) : isList
          ? tools.map(({ name, status, packageName }) => `${name.padEnd(9)}  ${status}  ${packageName}\n`).join("")
          : `${version}\n`;
        io.stdout.write(json ? `${JSON.stringify({ ok: true, ...payload })}\n` : plain);
        return 0;
      }
      default:
        return error(command.startsWith("-") ? "DEVROLL_INVALID_ARGUMENTS" : "DEVROLL_UNKNOWN_COMMAND", `Unknown Devroll command or option ${JSON.stringify(command)}. Run devroll help.`);
    }
  } catch (failure) {
    return error("DEVROLL_FAILED", failure instanceof Error ? failure.message : String(failure));
  }
}

/** @internal Restores the invocation directory after on-demand CLI resolution. */
export function restoreLauncherContext(): void {
  const expectedVersion = process.env.DEVROLL_LAUNCHER_VERSION;
  const caller = process.env.DEVROLL_LAUNCHER_CWD;
  delete process.env.DEVROLL_LAUNCHER_VERSION;
  delete process.env.DEVROLL_LAUNCHER_CWD;
  if (expectedVersion !== undefined && expectedVersion !== version) {
    throw new Error(`Expected @devroll/cli@${expectedVersion}, found @devroll/cli@${version}.`);
  }
  if (caller !== undefined) {
    if (!caller) throw new Error("The Devroll launcher's invocation directory is empty.");
    process.chdir(caller);
  }
}
