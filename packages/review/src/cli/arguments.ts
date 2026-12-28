export type Flags = Map<string, string | true>;
export interface Arguments { command: string; flags: Flags; positionals: string[] }

const runOptions = ["base", "head", "issue", "pull-request", "target-branch", "config", "policy"];
const reviewSwitches = ["trusted-config-from-base", "gate"];
const commands: Record<string, { values: string[]; switches: string[] }> = {
  review: { values: [...runOptions, "output"], switches: reviewSwitches },
  panel: { values: [...runOptions, "since", "panel", "output"], switches: reviewSwitches },
  preflight: { values: runOptions, switches: ["trusted-config-from-base"] },
  init: { values: [], switches: ["panel"] },
  report: { values: ["input"], switches: ["panel"] },
  render: { values: ["input"], switches: [] },
  evaluate: { values: ["input"], switches: [] },
  publish: { values: ["input", "repository", "pull-request", "head", "profile", "publisher-login"], switches: [] },
  help: { values: [], switches: [] },
  version: { values: [], switches: [] },
};

export function parseArguments(argv: readonly string[]): Arguments {
  const [first, ...rest] = argv;
  const optionFirst = first === undefined || (first.startsWith("--") && first !== "--help" && first !== "--version");
  const command = first === "--help" ? "help" : first === "--version" ? "version" : optionFirst ? "review" : first;
  if (!Object.hasOwn(commands, command) || first === "review" || first === "version") throw new Error(`Unknown review command ${first}.`);
  return { command, flags: parseOptions(command, optionFirst ? argv : rest), positionals: [] };
}

function parseOptions(command: string, argv: readonly string[]): Flags {
  const flags: Flags = new Map();
  const { values, switches } = commands[command];
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index];
    if (!token.startsWith("--")) throw new Error(`Unexpected argument ${token}.`);
    const separator = token.indexOf("=");
    const name = token.slice(2, separator < 0 ? undefined : separator);
    if (flags.has(name)) throw new Error(`Duplicate option --${name}.`);
    if (values.includes(name) || name === "root") {
      const value = separator < 0 ? argv[++index] : token.slice(separator + 1);
      if (!value || (separator < 0 && value.startsWith("--"))) throw new Error(`--${name} requires a value.`);
      flags.set(name, value);
    } else if (switches.includes(name) || name === "help" || (name === "json" && command !== "help" && command !== "version")) {
      if (separator >= 0) throw new Error(`--${name} takes no value.`);
      flags.set(name, true);
    } else throw new Error(`Unknown option --${name} for review ${command}.`);
  }
  if (flags.has("gate") && flags.has("help")) throw new Error("--gate cannot be used with --help.");
  return flags;
}

export function required(flags: Flags, name: string): string {
  const value = optional(flags, name);
  if (!value) throw new Error(`--${name} is required.`);
  return value;
}

export function optional(flags: Flags, name: string): string | undefined {
  const value = flags.get(name);
  return typeof value === "string" ? value : undefined;
}

export function parsePullRequest(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const number = Number(value);
  if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(number) || number <= 0) {
    throw new Error("--pull-request must be a positive safe decimal integer.");
  }
  return number;
}
