import { createHash, createHmac, randomUUID } from "node:crypto";
import { constants, lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { isIP } from "node:net";
import { homedir } from "node:os";
import path from "node:path";

import { withFileLock } from "../ports/lock.js";

export const MAX_MACHINE_LIFE_MS = 14 * 24 * 60 * 60 * 1_000;

export interface RegisteredMachine {
  readonly provider: "ssh";
  readonly name: string;
  readonly sshHost: string;
  readonly host: string;
  readonly user: string;
  readonly port: number;
  readonly hostKey: readonly string[];
  readonly identity: { readonly file: string };
  readonly maxLifeMs: number;
  readonly signIn: "no";
  readonly revision: string;
}

export interface MachineRegistrationInput {
  name: string;
  provider: string;
  sshHost: string;
  sshConfigPath?: string;
  maxLifeMs?: number;
  signIn?: string;
}

/** Return false only after ruling out both active and cleanup-pending claims. */
export type MachineInUse = (machine: RegisteredMachine) => boolean | Promise<boolean>;

export interface RegisterMachineOptions extends MachineRegistrationInput {
  stateDir: string;
  isInUse: MachineInUse;
}

export class MachineRegistryError extends Error {
  constructor(
    readonly code: "DEVFN_MACHINE_INVALID" | "DEVFN_MACHINE_IN_USE" | "DEVFN_MACHINE_STATE",
    message: string,
  ) {
    super(message);
    this.name = "MachineRegistryError";
  }
}

const label = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const hostname = /^[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}$/;
const username = /^[a-zA-Z_][a-zA-Z0-9._-]{0,127}$/;
const fingerprint = /^SHA256:[A-Za-z0-9+/]{43}$/;
const revision = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const maxFileBytes = 4 * 1024 * 1024;

const matches = (value: unknown, pattern: RegExp): value is string => typeof value === "string" && pattern.test(value);
const validHost = (value: unknown): value is string =>
  matches(value, hostname) || (typeof value === "string" && !value.includes("%") && isIP(value) === 6);
const literalPath = (value: unknown): value is string =>
  typeof value === "string" && path.isAbsolute(value) && !/[%$\x00-\x1f\x7f]/.test(value);
const bounded = (value: unknown, limit: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= limit;
const missing = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
const owned = (uid: number) => process.getuid?.() === uid;
const registryPath = (stateDir: string) => path.join(stateDir, "machines.json");
const invalid = (message: string) => new MachineRegistryError("DEVFN_MACHINE_INVALID", message);
const invalidState = () => new MachineRegistryError("DEVFN_MACHINE_STATE", "The machine registry must be valid and private to the current user.");

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isRegisteredMachine(value: unknown): value is RegisteredMachine {
  return record(value) && value.provider === "ssh" && value.signIn === "no" &&
    matches(value.name, label) && matches(value.sshHost, label) && validHost(value.host) &&
    matches(value.user, username) && bounded(value.port, 65_535) &&
    Array.isArray(value.hostKey) && value.hostKey.length > 0 && value.hostKey.every((pin) => matches(pin, fingerprint)) &&
    record(value.identity) && literalPath(value.identity.file) &&
    bounded(value.maxLifeMs, MAX_MACHINE_LIFE_MS) && matches(value.revision, revision) &&
    Object.keys(value).length === 11 && Object.keys(value.identity).length === 1;
}

async function checkStateDir(stateDir: string): Promise<void> {
  const info = await lstat(stateDir);
  if (!info.isDirectory() || !owned(info.uid) || (info.mode & 0o022) !== 0) throw invalidState();
}

/** A missing file is distinct from a file whose ownership, mode or contents cannot be trusted. */
async function readUserFile(file: string, privateFile: boolean): Promise<string> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    const modeIsSafe = privateFile ? (info.mode & 0o7777) === 0o600 : (info.mode & 0o022) === 0;
    if (!info.isFile() || !owned(info.uid) || !modeIsSafe || info.size > maxFileBytes) throw new Error("Unsafe file.");
    const text = await handle.readFile("utf8");
    if (Buffer.byteLength(text) > maxFileBytes || text.includes("\0")) throw new Error("Invalid file contents.");
    return text;
  } finally {
    await handle.close();
  }
}

export async function listRegisteredMachines(stateDir: string): Promise<RegisteredMachine[]> {
  try {
    await checkStateDir(stateDir);
    const stored: unknown = JSON.parse(await readUserFile(registryPath(stateDir), true));
    if (!record(stored) || stored.version !== 1 || !Array.isArray(stored.machines) ||
      !stored.machines.every(isRegisteredMachine)) throw invalidState();
    const machines: RegisteredMachine[] = stored.machines;
    const names = new Set(machines.map(({ name }) => name));
    if (names.size !== machines.length) throw invalidState();
    return machines.sort((left, right) => left.name.localeCompare(right.name));
  } catch (error) {
    if (missing(error)) return [];
    throw invalidState();
  }
}

export async function readRegisteredMachine(stateDir: string, name: string): Promise<RegisteredMachine | undefined> {
  if (!matches(name, label)) throw invalid("Invalid machine name.");
  return (await listRegisteredMachines(stateDir)).find((machine) => machine.name === name);
}

/** Hold this same lock while reading a registration and publishing its first stable active claim. */
export async function withMachineRegistryLock<T>(stateDir: string, action: () => Promise<T>): Promise<T> {
  try {
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    await checkStateDir(stateDir);
  } catch {
    throw invalidState();
  }
  return await withFileLock(path.join(stateDir, "machines.lock"), action);
}

async function writeRegistry(stateDir: string, machines: RegisteredMachine[]): Promise<void> {
  const contents = `${JSON.stringify({ version: 1, machines }, null, 2)}\n`;
  if (Buffer.byteLength(contents) > maxFileBytes) throw invalidState();
  const target = registryPath(stateDir);
  const temporary = `${target}.${randomUUID()}.tmp`;
  const handle = await open(temporary, "wx", 0o600).catch(() => { throw invalidState(); });
  try {
    try {
      await handle.chmod(0o600);
      await handle.writeFile(contents, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, target);
  } catch {
    await unlink(temporary).catch(() => undefined);
    throw invalidState();
  }
}

const disabledSettings = new Map([
  ["identitiesonly", "yes"], ["identityagent", "none"], ["forwardagent", "no"],
  ["proxycommand", "none"], ["proxyjump", "none"],
]);
const sshFields = new Set(["hostname", "user", "port", "identityfile", "userknownhostsfile"]);

/** Read one literal Host stanza. The application never gives this file to OpenSSH. */
function readHostStanza(text: string, alias: string): Map<string, string> {
  const fields = new Map<string, string>();
  let found = false;
  let selected = false;
  let inHost = false;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const [, keyword, argument] = /^([a-z][a-z0-9]*)(?:[ \t]*=[ \t]*|[ \t]+)(.*)$/i.exec(trimmed) ?? [];
    const key = keyword?.toLowerCase();
    if (key === "host") {
      const aliases = argument.replace(/[ \t]+#.*/, "").split(/[ \t]+/);
      selected = aliases.some((item) => item.toLowerCase() === alias.toLowerCase());
      if (selected && (found || !aliases.every((item) => label.test(item)))) {
        throw invalid("Use one unambiguous literal Host stanza for the SSH alias.");
      }
      inHost = true;
      found ||= selected;
      continue;
    }
    if (key === "match" || (key === "include" && (selected || !inHost))) {
      throw invalid("Use a scoped SSH configuration with a literal Host stanza and no Match or Include directives in its scope.");
    }
    if (!selected) continue;
    const valueMatch = /^(?:"([^"\\]+)"|([^ \t"'\\#]+))(?:[ \t]+#.*)?$/.exec(argument ?? "");
    const value = valueMatch?.[1] ?? valueMatch?.[2];
    if (key && value && disabledSettings.get(key) === value.toLowerCase()) continue;
    if (!key || !value || !sshFields.has(key) || fields.has(key)) {
      throw invalid("The selected SSH Host stanza contains an unsupported or duplicate setting.");
    }
    fields.set(key, value);
  }
  if (!found) throw invalid("The SSH alias needs a literal Host stanza in the selected SSH configuration.");
  return fields;
}

function localSshPath(value: string | undefined, home: string): string {
  const file = value?.startsWith("~/") ? path.join(home, value.slice(2)) : value;
  if (!literalPath(file)) throw invalid("Use a literal absolute or ~/ path for each SSH file.");
  return file;
}

function decodeBase64(value: string): Buffer | undefined {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return undefined;
  const bytes = Buffer.from(value, "base64");
  const canonical = bytes.toString("base64");
  return value === canonical || value === canonical.replace(/=+$/, "") ? bytes : undefined;
}

// SSH known_hosts globs are relevant to exclusions and revocation, even when
// the pin itself must come from a literal or hashed endpoint entry.
function hostPatternMatches(pattern: string, endpoint: string): boolean {
  let offset = 0;
  let lastStar = -1;
  let restart = 0;
  for (let index = 0; index < endpoint.length;) {
    const char = pattern[offset];
    if (char === "?" || char === endpoint[index]) {
      offset++;
      index++;
    } else if (char === "*") {
      lastStar = offset++;
      restart = index;
    } else if (lastStar !== -1) {
      offset = lastStar + 1;
      index = ++restart;
    } else {
      return false;
    }
  }
  return /^\**$/.test(pattern.slice(offset));
}

function selectsEndpoint(hosts: string, endpoint: string, marked: boolean): boolean {
  if (hosts.startsWith("|")) {
    const [, saltText, hashText] = /^\|1\|([^|]+)\|([^|]+)$/.exec(hosts) ?? [];
    const salt = saltText && decodeBase64(saltText);
    const hash = hashText && decodeBase64(hashText);
    return !!salt && salt.length === 20 && !!hash && createHmac("sha1", salt).update(endpoint).digest().equals(hash);
  }
  const patterns = hosts.toLowerCase().split(",");
  if (patterns.some((item) => item.startsWith("!") && hostPatternMatches(item.slice(1), endpoint))) return false;
  return marked ? patterns.some((item) => hostPatternMatches(item, endpoint)) : patterns.includes(endpoint);
}

function pinnedFingerprints(text: string, host: string, port: number): string[] {
  const endpoint = port === 22 ? host : `[${host}]:${port}`;
  const pins = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const fields = trimmed.split(/[ \t]+/);
    const marker = fields[0].startsWith("@") ? fields.shift() : undefined;
    const [hosts, algorithm, encoded] = fields;
    if (!hosts || !selectsEndpoint(hosts, endpoint, marker !== undefined)) continue;
    // CA trust is outside the pinned-key workflow. A revoked row must never become a pin.
    if (marker !== undefined) {
      if (marker === "@cert-authority") continue;
      throw invalid("The selected known_hosts entries contain a revoked key or an unsupported marker.");
    }
    const blob = encoded && decodeBase64(encoded);
    if (!matches(algorithm, /^[a-zA-Z0-9._@-]+$/) || !blob || blob.length <= 4 + algorithm.length ||
      blob.readUInt32BE(0) !== algorithm.length || !blob.subarray(4, 4 + algorithm.length).equals(Buffer.from(algorithm))) {
      throw invalid("The selected known_hosts entries contain a malformed public key.");
    }
    pins.add(`SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`);
  }
  if (pins.size === 0) throw invalid("No pinned SSH host key was found for the configured hostname and port.");
  return [...pins].sort();
}

async function sshTarget({ sshHost, sshConfigPath }: MachineRegistrationInput): Promise<Pick<RegisteredMachine, "host" | "user" | "port" | "identity" | "hostKey">> {
  const home = homedir();
  const configFile = sshConfigPath === undefined ? path.join(home, ".ssh", "config") : sshConfigPath;
  if (!literalPath(configFile)) throw invalid("Use an absolute path for the SSH configuration file.");
  const config = await readUserFile(configFile, false).catch(() => {
    throw invalid("The selected SSH configuration must be a readable, user-owned local file.");
  });
  const fields = readHostStanza(config, sshHost);
  const host = fields.get("hostname")?.toLowerCase();
  const user = fields.get("user");
  const portText = fields.get("port") ?? "22";
  const port = /^\d+$/.test(portText) ? Number(portText) : NaN;
  if (!validHost(host) || !matches(user, username) || !bounded(port, 65_535)) {
    throw invalid("The SSH Host stanza needs a literal HostName, User and a valid Port when supplied.");
  }
  const file = localSshPath(fields.get("identityfile"), home);
  const identityInfo = await lstat(file).catch(() => undefined);
  if (!identityInfo?.isFile() || !owned(identityInfo.uid) || (identityInfo.mode & 0o077) !== 0) {
    throw invalid("IdentityFile must name a private, user-owned local file.");
  }
  const knownHosts = localSshPath(fields.get("userknownhostsfile") ?? "~/.ssh/known_hosts", home);
  const hosts = await readUserFile(knownHosts, false).catch(() => {
    throw invalid("UserKnownHostsFile must name a readable, user-owned local file.");
  });
  return { host, user, port, identity: { file }, hostKey: pinnedFingerprints(hosts, host, port) };
}

export async function registerMachine(options: RegisterMachineOptions): Promise<RegisteredMachine> {
  const { stateDir, name, provider, sshHost, isInUse } = options;
  const maxLifeMs = options.maxLifeMs === undefined ? MAX_MACHINE_LIFE_MS : options.maxLifeMs;
  if (!matches(name, label) || !matches(sshHost, label)) throw invalid("Use a literal machine name and SSH alias.");
  if (provider !== "ssh") throw invalid("The supported machine provider is ssh.");
  if (options.signIn !== undefined && options.signIn !== "no") throw invalid("Remote machines require --sign-in no. Run devroll up locally for sign-in.");
  if (!bounded(maxLifeMs, MAX_MACHINE_LIFE_MS)) throw invalid(`Machine lifetime must be an integer from 1 to ${MAX_MACHINE_LIFE_MS} milliseconds.`);
  const target = await sshTarget(options);
  return await withMachineRegistryLock(stateDir, async () => {
    const machines = await listRegisteredMachines(stateDir);
    const previous = machines.find((machine) => machine.name === name);
    if (previous && await Promise.resolve().then(() => isInUse(previous)).catch(() => undefined) !== false) {
      throw new MachineRegistryError("DEVFN_MACHINE_IN_USE", "The machine is in use or its active claims could not be verified.");
    }
    const machine: RegisteredMachine = { name, provider, sshHost, ...target, maxLifeMs, signIn: "no", revision: randomUUID() };
    await writeRegistry(stateDir, [...machines.filter((item) => item.name !== name), machine]);
    return machine;
  });
}
