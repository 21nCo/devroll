import { chmod, mkdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { DaemonHttpError } from "@devroll/local-daemon";
import { lockFile } from "@devroll/local-daemon/file-lock";
import type { AgentAdapter, AgentProbe } from "@devroll/harness";
import { z } from "zod";
import { agentHomeSchema, KNOWN_AGENT_KINDS, type AgentHome, type AgentHomeStatus } from "../protocol.js";
import { adapterMissing, describeAdapter, factsOf } from "./describe.js";
import { errorMessage, iterationError } from "./errors.js";
import { KeyedQueue, readJsonFile, replaceFile } from "./files.js";

const HOMES_FILE_VERSION = 1;
const DEFAULT_PROBE_CACHE_MS = 30_000;
const DEFAULT_PROBE_TIMEOUT_MS = 15_000;
const DEFAULT_LOCK_WAIT_MS = 5000;

const DEFAULT_HOME_PREFIX = "default-";

/** The id of an agent's default home: the home its CLI uses when none is named. */
export const defaultHomeId = (agent: string): string => `${DEFAULT_HOME_PREFIX}${agent}`;

/** True for the id of any agent's default home, loaded or not. No stored home has such an id. */
export const isDefaultHomeId = (homeId: string | null | undefined): boolean => typeof homeId === "string" && homeId.startsWith(DEFAULT_HOME_PREFIX);

/** The default home of each agent the daemon can run, in the order the adapters are given. They are not in the homes file. */
export function defaultAgentHomes(adapters: Readonly<Record<string, AgentAdapter>>): AgentHome[] {
  return Object.entries(adapters).map(([agent, adapter]) => ({
    id: defaultHomeId(agent), agent, label: `${describeAdapter(agent, adapter).description.displayName} default`, directory: null,
  }));
}

/** The default homes of the built-in agents. A daemon with more adapters has more: see `defaultAgentHomes`. */
export const DEFAULT_AGENT_HOMES: readonly AgentHome[] = Object.freeze([
  { id: defaultHomeId(KNOWN_AGENT_KINDS[0]), agent: KNOWN_AGENT_KINDS[0], label: "Claude Code default", directory: null },
  { id: defaultHomeId(KNOWN_AGENT_KINDS[1]), agent: KNOWN_AGENT_KINDS[1], label: "Codex default", directory: null },
]);

/** `~/.config/devroll/agents.json`: per user, shared by every Devroll tool, never inside a repository. */
export function defaultHomesFile(): string {
  return join(homedir(), ".config", "devroll", "agents.json");
}

const homesFileSchema = z.object({ homes: z.array(z.unknown()) });

type ProbeResult = Pick<AgentHomeStatus, "installed" | "version" | "meetsVersionFloor" | "signedIn" | "account" | "mcpRegistered" | "error" | "adapterLoaded">;

const NOTHING_FOUND = { installed: false, version: null, meetsVersionFloor: false, signedIn: null, account: null, mcpRegistered: null } as const;

export interface AgentHomeRegistryOptions {
  readonly homesFile: string;
  /** By agent kind. A home of a kind that is not here is listed as unavailable. */
  readonly adapters: Readonly<Record<string, AgentAdapter>>;
  readonly probe: (adapter: AgentAdapter, directory: string | null, signal: AbortSignal) => Promise<AgentProbe>;
  readonly isMcpRegistered?: (home: AgentHome) => Promise<boolean | null>;
  readonly idGenerator: () => string;
  readonly probeCacheMs?: number;
  readonly probeTimeoutMs?: number;
  /** How long a change waits while another process changes the homes file. */
  readonly lockWaitMs?: number;
}

export interface AgentHomeChanges {
  readonly label?: string | undefined;
  readonly directory?: string | null | undefined;
}

export interface AgentHomeRegistry {
  /** The default homes, then the owner's, in the order they were added. */
  list(): Promise<AgentHome[]>;
  find(homeId: string): Promise<AgentHome | null>;
  add(home: Omit<AgentHome, "id">): Promise<AgentHome>;
  update(homeId: string, changes: AgentHomeChanges): Promise<AgentHome>;
  remove(homeId: string): Promise<void>;
  status(home: AgentHome): Promise<AgentHomeStatus>;
  statuses(): Promise<AgentHomeStatus[]>;
  /** Forgets what the probes found, for one home or for all. */
  forget(home?: AgentHome): void;
}

const isDefault = isDefaultHomeId;

/** A usable home directory: absolute, there, and a directory. `null` is the CLI's default home. */
async function checkedDirectory(directory: string | null): Promise<string | null> {
  if (directory === null) return null;
  if (!isAbsolute(directory)) throw iterationError("invalid_home", "An agent home must be an absolute directory path");
  const path = resolve(directory);
  const found = await stat(path).catch(() => null);
  if (!found?.isDirectory()) throw iterationError("invalid_home", "The agent home is not an existing directory");
  return path;
}

export function createAgentHomeRegistry(options: AgentHomeRegistryOptions): AgentHomeRegistry {
  const { homesFile } = options;
  const cacheMs = options.probeCacheMs ?? DEFAULT_PROBE_CACHE_MS;
  const timeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const queue = new KeyedQueue();
  const probes = new Map<string, { readonly at: number; readonly result: Promise<ProbeResult> }>();
  const keyOf = (home: Pick<AgentHome, "agent" | "directory">) => `${home.agent}\n${home.directory ?? ""}`;

  /** The homes among a file's entries. An entry that is not a home is skipped. */
  function homesOf(entries: readonly unknown[]): AgentHome[] {
    const homes: AgentHome[] = [];
    for (const entry of entries) {
      const home = agentHomeSchema.safeParse(entry);
      if (home.success && !isDefault(home.data.id) && !homes.some(({ id }) => id === home.data.id)) homes.push(home.data);
    }
    return homes;
  }

  /** The owner's homes, to show. A file that is not JSON counts as empty. */
  async function read(): Promise<AgentHome[]> {
    const json = await readJsonFile(homesFile).catch(() => undefined);
    const file = homesFileSchema.safeParse(json);
    return file.success ? homesOf(file.data.homes) : [];
  }

  /**
   * The owner's homes, to change. Only a file that is not there is empty: one that cannot be read, or does not hold a
   * list of homes, is refused, because the change would be written over whatever it holds.
   */
  async function readToChange(): Promise<AgentHome[]> {
    const unreadable = (why: string) => new DaemonHttpError(500, "internal", `The agent homes file ${homesFile} could not be read (${why}), so nothing was changed. Fix or remove the file, then try again.`);
    const json = await readJsonFile(homesFile).catch((error: unknown) => {
      throw unreadable(errorMessage(error));
    });
    if (json === undefined) return [];
    const file = homesFileSchema.safeParse(json);
    if (!file.success) throw unreadable("it does not hold a list of homes");
    // The file is written whole from what is read here, so anything not understood would be lost.
    const { schemaVersion = HOMES_FILE_VERSION, ...fields } = json as Record<string, unknown>;
    const homes = homesOf(file.data.homes);
    if (schemaVersion !== HOMES_FILE_VERSION || Object.keys(fields).some((name) => name !== "homes") || !isDeepStrictEqual(homes, file.data.homes)) {
      throw unreadable("it holds something this version does not know");
    }
    return homes;
  }

  async function write(homes: readonly AgentHome[]): Promise<void> {
    await replaceFile(homesFile, `${JSON.stringify({ schemaVersion: HOMES_FILE_VERSION, homes }, null, 2)}\n`, 0o600);
    await chmod(homesFile, 0o600);
  }

  /**
   * Reads, changes and writes the homes file while no other change runs: none from this process, through the queue,
   * and none from another daemon, which shares the file and not the queue, through the file's lock.
   */
  const change = <T>(run: (homes: AgentHome[]) => Promise<{ homes: AgentHome[]; result: T }>): Promise<T> =>
    queue.run("homes", async () => {
      const directory = dirname(homesFile);
      const made = await mkdir(directory, { recursive: true, mode: 0o700 });
      // Only a folder made here is narrowed: one that was there already is the owner's to arrange.
      if (made !== undefined) await chmod(directory, 0o700);
      // Daemons of different projects share the file and not the queue: the lock makes them change it in turn.
      const release = await lockFile(homesFile, {
        waitMs: options.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS,
        busy: (lock) => new DaemonHttpError(503, "internal", `Another Devroll process is changing the agent homes file, so nothing was changed. Try again; if this stays, check that no Devroll tool is running and delete ${lock}.`),
      });
      try {
        const next = await run(await readToChange());
        await write(next.homes);
        return next.result;
      } finally {
        // A lock that could not be removed is this process's still, and its next change takes it over.
        await release().catch(() => undefined);
      }
    });

  async function probe(home: AgentHome): Promise<ProbeResult> {
    const adapter = Object.hasOwn(options.adapters, home.agent) ? options.adapters[home.agent] : undefined;
    // A home added while its adapter was loaded stays listed, so that loading the adapter again brings it back.
    if (!adapter) return { ...NOTHING_FOUND, error: `${adapterMissing(home.agent)}.`, adapterLoaded: false };
    const abort = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        abort.abort();
        reject(new Error(`The agent did not answer within ${Math.round(timeoutMs / 1000)} seconds`));
      }, timeoutMs);
    });
    try {
      const [found, mcpRegistered] = await Promise.race([
        Promise.all([
          options.probe(adapter, home.directory, abort.signal),
          // Where MCP servers are given per session there is nothing to register in the home.
          adapter.capabilities.sessionMcpServers ? true : options.isMcpRegistered?.(home).catch(() => null) ?? null,
        ]),
        timedOut,
      ]);
      const { installed, version, meetsVersionFloor, signedIn, account, error } = found;
      return { installed, version, meetsVersionFloor, signedIn, account, mcpRegistered, error };
    } catch (error) {
      return { ...NOTHING_FOUND, error: errorMessage(error) };
    } finally {
      clearTimeout(timer);
    }
  }

  async function status(home: AgentHome): Promise<AgentHomeStatus> {
    const key = keyOf(home);
    let entry = probes.get(key);
    if (!entry || performance.now() - entry.at >= cacheMs) {
      entry = { at: performance.now(), result: probe(home) };
      probes.set(key, entry);
    }
    return { ...home, ...(await entry.result) };
  }

  const list = async () => [...defaultAgentHomes(options.adapters), ...await read()];

  return {
    list,
    status,
    // Every home is probed at once: each probe starts a CLI and waits for it.
    statuses: async () => Promise.all((await list()).map(status)),

    async find(homeId) {
      return (await list()).find(({ id }) => id === homeId) ?? null;
    },

    forget(home) {
      if (home) probes.delete(keyOf(home));
      else probes.clear();
    },

    async add(home) {
      if (!factsOf(options.adapters, home.agent)) throw iterationError("invalid_request", `${adapterMissing(home.agent)}.`);
      const directory = await checkedDirectory(home.directory);
      return change(async (homes) => {
        const added: AgentHome = agentHomeSchema.parse({ id: options.idGenerator(), agent: home.agent, label: home.label, directory });
        return { homes: [...homes, added], result: added };
      });
    },

    async update(homeId, changes) {
      if (isDefault(homeId)) throw iterationError("invalid_request", "A default agent home cannot be changed");
      const directory = changes.directory === undefined ? undefined : await checkedDirectory(changes.directory);
      return change(async (homes) => {
        const current = homes.find(({ id }) => id === homeId);
        if (!current) throw iterationError("home_not_found", "There is no such agent home");
        const updated: AgentHome = { ...current, label: changes.label ?? current.label, directory: directory === undefined ? current.directory : directory };
        return { homes: homes.map((home) => (home === current ? updated : home)), result: updated };
      });
    },

    async remove(homeId) {
      if (isDefault(homeId)) throw iterationError("invalid_request", "A default agent home cannot be removed");
      await change(async (homes) => {
        if (!homes.some(({ id }) => id === homeId)) throw iterationError("home_not_found", "There is no such agent home");
        return { homes: homes.filter(({ id }) => id !== homeId), result: undefined };
      });
    },
  };
}
