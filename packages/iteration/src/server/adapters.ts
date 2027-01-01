import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { AgentAdapter } from "@devroll/harness";
import { z } from "zod";
import { agentKindSchema, KNOWN_AGENT_KINDS } from "../protocol.js";
import { errorMessage } from "./errors.js";
import { checkLink } from "./store.js";

/** `~/.config/devroll/adapters.json`: per user, beside the agent homes file, never inside a repository. */
export function defaultAdaptersFile(): string {
  return join(homedir(), ".config", "devroll", "adapters.json");
}

const entrySchema = z.union([
  z.string().min(1).max(1024),
  z.object({ module: z.string().min(1).max(1024), enabled: z.boolean().optional() }),
]);
const fileSchema = z.object({ adapters: z.array(z.unknown()).max(50) });

/** What became of one entry of the adapters file. */
export interface AdapterLoadResult {
  /** The entry as written: a package name or an absolute file path. */
  readonly module: string;
  readonly status: "loaded" | "skipped";
  /** The agent kind it brought, when it got that far. */
  readonly kind: string | null;
  /** Why it was skipped. */
  readonly reason: string | null;
}

export interface LoadedAdapters {
  /** The built-in adapters first, then the loaded ones in the order of the file. */
  readonly adapters: Record<string, AgentAdapter>;
  readonly file: string;
  /** Why the whole file was left unread, or null. A file that is not there is no problem. */
  readonly problem: string | null;
  readonly results: readonly AdapterLoadResult[];
}

export interface LoadAdaptersOptions {
  /** The adapters the product ships. Their kinds cannot be taken by a loaded one. */
  readonly builtIn: Readonly<Record<string, AgentAdapter>>;
  /** Defaults to `~/.config/devroll/adapters.json`. */
  readonly file?: string;
  /** Told what was loaded and what was skipped, one line each. Defaults to nothing. */
  readonly log?: (line: string) => void;
  /** Replaces `import()`, for tests. */
  readonly importModule?: (url: string) => Promise<unknown>;
}

/**
 * Why a file or folder cannot be trusted to hold code this user chose, or null. It must belong to this user (or to
 * root) and be writable by nobody else; otherwise another account on the machine could put code there.
 */
async function ownershipProblem(path: string, what: string): Promise<string | null> {
  const uid = process.getuid?.();
  if (uid === undefined) return "adapters are loaded on macOS and Linux only";
  const found = await stat(path).catch(() => null);
  if (!found) return `${what} could not be read`;
  if (found.uid !== uid && found.uid !== 0) return `${what} belongs to another user`;
  if ((found.mode & 0o022) !== 0) return `${what} is writable by other users (run: chmod go-w '${path}')`;
  return null;
}

const record = (value: unknown): Record<string, unknown> | null => (typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null);

/** Checks every folder on the way to the file, including the targets of directory links. */
const pathProblem = (file: string, what: string, folder: string): Promise<string | null> =>
  checkLink(file, (path, writable) => new Error(`${path === file ? what : folder} ${writable ? "is writable by other users" : "belongs to another user"} (${path})`))
    .then(() => null, errorMessage);

/** The file a package is imported by, from its package.json: `exports["."]` (its `import` or `default`), else `module` or `main`. */
function packageEntry(manifest: Record<string, unknown>): unknown {
  const exported = record(manifest.exports)?.["."] ?? manifest.exports;
  if (typeof exported === "string") return exported;
  const conditions = record(exported);
  return conditions ? conditions.import ?? conditions.default : manifest.module ?? manifest.main ?? "index.js";
}

/** The file an entry names: an absolute path as it is, a package looked up from the folder of the adapters file. */
async function locate(module: string, file: string): Promise<string> {
  if (isAbsolute(module)) return resolve(module);
  if (!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(module)) throw new Error("it must be an absolute file path or a package name");
  const directory = dirname(file);
  const roots = (createRequire(file).resolve.paths(module) ?? []).map((folder) => join(folder, module));
  const root = (await Promise.all(roots.map(async (path) => await lstat(path).catch(() => null) ? path : null))).find(Boolean);
  if (!root) throw new Error(`the package is not installed in ${directory} (run: npm install --prefix '${directory}' ${module})`);
  const unsafe = await pathProblem(root, "the package", "the module's folder");
  if (unsafe) throw new Error(unsafe);
  try {
    const entry = createRequire(file).resolve(module);
    if (entry.startsWith(`${await realpath(root)}/`)) return entry;
  } catch {
    // A package that can only be imported has no entry `require` may see.
  }
  const text = await readFile(join(root, "package.json"), "utf8").catch(() => null);
  if (text === null) throw new Error(`the package is not installed in ${directory} (run: npm install --prefix '${directory}' ${module})`);
  const entry = packageEntry(record(JSON.parse(text)) ?? {});
  if (typeof entry !== "string") throw new Error("the package names no entry file to import");
  const located = resolve(root, entry);
  const inside = located.startsWith(`${root}/`) && (await realpath(located)).startsWith(`${await realpath(root)}/`);
  if (!inside) throw new Error("the package's entry file is outside the package");
  return located;
}

/** What is wrong with a value offered as an adapter, or null. */
function adapterProblem(value: unknown): string | null {
  if (typeof value !== "object" || value === null) return "its default export is not an adapter object";
  const adapter = value as Partial<AgentAdapter>;
  if (!agentKindSchema.safeParse(adapter.kind).success) return "its kind is not a lower-case slug such as my-agent";
  if (typeof adapter.start !== "function" || typeof adapter.probe !== "function") return "it has no start and probe functions";
  const capabilities = adapter.capabilities as Record<string, unknown> | undefined;
  if (!capabilities || ["approvals", "streamingText", "sessionMcpServers", "presetChangeable"].some((name) => typeof capabilities[name] !== "boolean")) {
    return "its capabilities are incomplete";
  }
  if (typeof adapter.versionFloor !== "string") return "it has no versionFloor";
  if (typeof (adapter as { description?: unknown }).description !== "object" || (adapter as { description?: unknown }).description === null) {
    return "it does not describe itself (build it with defineAgentAdapter from @devroll/harness)";
  }
  return null;
}

async function loadOne(module: string, file: string, taken: ReadonlySet<string>, importModule: (url: string) => Promise<unknown>): Promise<AdapterLoadResult & { adapter?: AgentAdapter }> {
  const skipped = (reason: string, kind: string | null = null) => ({ module, status: "skipped" as const, kind, reason });
  try {
    const entry = await locate(module, file);
    const located = await realpath(entry);
    const unsafe = await ownershipProblem(located, "the module file") ?? await pathProblem(entry, "the module file", "the module's folder");
    if (unsafe) return skipped(unsafe);
    const loaded = await importModule(pathToFileURL(located).href) as { default?: unknown };
    let exported = loaded?.default;
    // A module may export a function that makes the adapter.
    if (typeof exported === "function") exported = await (exported as () => unknown)();
    const problem = adapterProblem(exported);
    if (problem) return skipped(problem);
    const adapter = exported as AgentAdapter;
    if (taken.has(adapter.kind)) return skipped(`the kind ${adapter.kind} is already taken`, adapter.kind);
    return { module, status: "loaded", kind: adapter.kind, reason: null, adapter };
  } catch (error) {
    return skipped(errorMessage(error));
  }
}

/**
 * The adapters a daemon runs: the built-in ones and those named in the user's adapters file. An adapter is code
 * that runs inside the daemon with the user's rights, so the file is read only from the user's own config folder and
 * only when it, each module and their ancestors are held by the user or root. A bad entry is
 * reported and skipped; it never stops the daemon or the built-in agents. Nothing over HTTP can add an adapter.
 */
export async function loadAgentAdapters(options: LoadAdaptersOptions): Promise<LoadedAdapters> {
  const file = options.file ?? defaultAdaptersFile();
  const log = options.log ?? (() => undefined);
  const importModule = options.importModule ?? ((url: string) => import(url) as Promise<unknown>);
  const adapters: Record<string, AgentAdapter> = { ...options.builtIn };
  const results: AdapterLoadResult[] = [];
  const done = (problem: string | null): LoadedAdapters => {
    if (problem) log(`Agent adapters: ${file} was not read: ${problem}.`);
    return { adapters, file, problem, results };
  };

  const entry = await lstat(file).catch(() => null);
  if (!entry) return done(null);
  if (!entry.isFile()) return done("it is not a regular file");
  const unsafe = await ownershipProblem(file, "the file") ?? await pathProblem(file, "the file", "its folder");
  if (unsafe) return done(unsafe);
  let json: unknown;
  try {
    json = JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    return done(`it is not JSON (${errorMessage(error)})`);
  }
  const parsed = fileSchema.safeParse(json);
  if (!parsed.success) return done("it needs an \"adapters\" list");

  const taken = new Set<string>([...KNOWN_AGENT_KINDS, ...Object.keys(options.builtIn)]);
  for (const raw of parsed.data.adapters) {
    const item = entrySchema.safeParse(raw);
    if (!item.success) {
      results.push({ module: JSON.stringify(raw)?.slice(0, 200) ?? "?", status: "skipped", kind: null, reason: "an entry is a module name, an absolute path, or { \"module\": … }" });
      continue;
    }
    const module = typeof item.data === "string" ? item.data : item.data.module;
    if (typeof item.data !== "string" && item.data.enabled === false) {
      results.push({ module, status: "skipped", kind: null, reason: "it is switched off (\"enabled\": false)" });
      continue;
    }
    const { adapter, ...result } = await loadOne(module, file, taken, importModule);
    if (adapter) {
      adapters[adapter.kind] = adapter;
      taken.add(adapter.kind);
    }
    results.push(result);
  }
  for (const result of results) {
    log(result.status === "loaded" ? `Agent adapters: loaded ${result.kind} from ${result.module}.` : `Agent adapters: skipped ${result.module}: ${result.reason}.`);
  }
  return done(null);
}

/** The outcome in lines a person can read, for a command line. */
export function describeLoadedAdapters(loaded: LoadedAdapters, builtIn: readonly string[]): string[] {
  const lines = [`Built in: ${builtIn.join(", ")}`, `Adapters file: ${loaded.file}`];
  if (loaded.problem) lines.push(`Not read: ${loaded.problem}.`);
  else if (loaded.results.length === 0) lines.push("No other adapters are configured.");
  for (const result of loaded.results) {
    lines.push(result.status === "loaded" ? `loaded   ${result.kind}  (${result.module})` : `skipped  ${result.module}: ${result.reason}`);
  }
  return lines;
}

export interface DaemonAdaptersOptions {
  /** Adapters given in place of the product's own, as tests do. With them the user's file is read only when `file` names one. */
  readonly given?: Readonly<Record<string, AgentAdapter>> | undefined;
  /** The adapters the product ships, loaded when none are given. */
  readonly builtIn: () => Promise<Readonly<Record<string, AgentAdapter>>>;
  /** The user's adapters file; `null` reads none. Defaults to `~/.config/devroll/adapters.json`. */
  readonly file?: string | null | undefined;
  /** Told what was loaded and skipped. Defaults to the daemon's standard error. */
  readonly log?: ((line: string) => void) | undefined;
}

/** The adapters a product's daemon starts with: its own, and those the user's adapters file names. */
export async function daemonAdapters(options: DaemonAdaptersOptions): Promise<Record<string, AgentAdapter>> {
  const builtIn = options.given ?? await options.builtIn();
  const file = options.file === undefined ? (options.given ? null : defaultAdaptersFile()) : options.file;
  if (file === null) return { ...builtIn };
  const log = options.log ?? ((line: string) => void process.stderr.write(`${line}\n`));
  return (await loadAgentAdapters({ builtIn, file, log })).adapters;
}
