import { randomBytes, randomUUID } from "node:crypto";
import { chmod, link, lstat, mkdir, open, readdir, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { resolveContainedPath, resolveDevFnManifestPath, DevFnConfigError, type DevFnConfig, type EnvironmentOutput } from "../config/index.js";
import { resolveExplicitConfigFolder } from "../config/load.js";
import { DEFAULT_RUNTIME, isNamedRuntime, resolveInstanceIdentity, selectRuntime } from "./identity.js";
import { DevFnError, type LifecycleReceipt } from "./types.js";

/**
 * The checkout directories that hold DevFn's own state: instance runtime
 * directories and the receipts, among which the environment-output claims
 * live. Both were DevFn's in every release.
 */
export const devfnStateDirectories = (runtimeDir: string | undefined): string[] => [path.join(runtimeDir ?? ".devfn", "instances"), path.join(".devfn", "receipts")];

export function runtimeDirectory(config: DevFnConfig, root: string, instanceId: string): string {
  return path.join(root, config.runtimeDir ?? ".devfn", "instances", instanceId);
}

export async function secureRuntimeDirectory(config: DevFnConfig, root: string, instanceId: string): Promise<string> {
  return await resolveContainedPath(root, path.join(config.runtimeDir ?? ".devfn", "instances", instanceId), "runtimeDir");
}

export function receiptPath(config: DevFnConfig, root: string, instanceId: string): string {
  return path.join(runtimeDirectory(config, root, instanceId), "receipt.json");
}

async function stableReceiptPath(root: string, instanceId: string): Promise<string> {
  return await resolveContainedPath(root, path.join(".devfn", "receipts", `${instanceId}.json`), "receipt");
}

/** A parsed receipt of this root and instance, or undefined when the file is missing, malformed or another's. */
async function parseReceipt(candidate: string, root: string, instanceId?: string): Promise<LifecycleReceipt | undefined> {
  try {
    const value = JSON.parse(await readFile(candidate, "utf8")) as LifecycleReceipt;
    const [canonicalRoot, receiptRoot, canonicalRuntime] = await Promise.all([realpath(root), realpath(value.root), realpath(value.runtimeDir)]);
    const relativeRuntime = path.relative(canonicalRoot, canonicalRuntime);
    if (value.version === 1 && typeof value.instanceId === "string" && (instanceId === undefined || value.instanceId === instanceId) && receiptRoot === canonicalRoot && relativeRuntime !== "" &&
      !relativeRuntime.startsWith(`..${path.sep}`) && relativeRuntime !== ".." && !path.isAbsolute(relativeRuntime)) return value;
  } catch { /* Not a receipt of this root. */ }
  return undefined;
}

/**
 * The receipt of one runtime's instance. Receipts of earlier releases record
 * no runtime and belong to the default runtime. A receipt at this instance's
 * paths that records another runtime cannot be attributed to either, so it
 * is refused rather than adopted or cleaned up.
 */
export async function readReceipt(config: DevFnConfig, root: string, instanceId: string, runtime: string = DEFAULT_RUNTIME): Promise<LifecycleReceipt | null> {
  const configuredDirectory = await secureRuntimeDirectory(config, root, instanceId).catch(() => undefined);
  const stable = await stableReceiptPath(root, instanceId).catch(() => undefined);
  for (const candidate of [...(stable ? [stable] : []), ...(configuredDirectory ? [path.join(configuredDirectory, "receipt.json")] : [])]) {
    const value = await parseReceipt(candidate, root, instanceId);
    if (!value) continue; // Try the configured legacy receipt next.
    if ((value.runtime ?? DEFAULT_RUNTIME) !== runtime) {
      throw new DevFnError("DEVFN_RUNTIME_INVALID", `Receipt ${candidate} of instance ${instanceId} records runtime ${JSON.stringify(String(value.runtime).slice(0, 64))}, not ${runtime}; DevFn will not guess which runtime owns it. Inspect it, stop what it lists, then remove it.`,
        { instanceId, runtime, recordedRuntime: value.runtime });
    }
    return value;
  }
  return null;
}

/** Find a remote lifecycle from a subdirectory without importing its provider. */
export async function findRemoteRuntime(cwd: string, runtime?: string, discoverAncestors = true, manifest?: string): Promise<LifecycleReceipt | null> {
  const selected = selectRuntime(runtime);
  let root = manifest ? await resolveExplicitConfigFolder(path.join(cwd, manifest)) : await realpath(cwd);
  for (;;) {
    const parent = path.dirname(root);
    if (parent === root) return null;
    const receipt = await readStableRemoteReceipt(root, selected, manifest && path.join(root, manifest));
    if (receipt) return receipt;
    if (!discoverAncestors) return null;
    try {
      await resolveDevFnManifestPath({ cwd: root, discoverAncestors: false, stderr: () => {} });
      return null;
    } catch (error) {
      if (!(error instanceof DevFnConfigError) || error.code !== "DEVFN_CONFIG_NOT_FOUND") throw error;
    }
    root = parent;
  }
}

export async function matchesRemoteManifest(recorded: string, requested: string): Promise<boolean> {
  if (recorded === requested) return true;
  try {
    return (await lstat(recorded)).isFile() && await realpath(recorded) === await realpath(requested);
  } catch { return false; }
}

/** A remote lifecycle is reachable even if its manifest has been removed. */
export async function readStableRemoteReceipt(root: string, runtime: string, manifest?: string): Promise<LifecycleReceipt | null> {
  const directory = await resolveContainedPath(root, path.join(".devfn", "receipts"), "receipt");
  const names = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [] as string[];
    throw error;
  });
  const found = [];
  for (const name of names.filter((file) => /^[0-9a-f]{12}\.json$/.test(file))) {
    const value = await parseReceipt(path.join(directory, name), root, name.slice(0, -5));
    if (!value?.remote || value.state === "stopped" || (value.runtime ?? DEFAULT_RUNTIME) !== runtime) continue;
    if (manifest && !await matchesRemoteManifest(value.remote.manifest, manifest)) continue;
    const identity = await resolveInstanceIdentity(value.projectId, root, runtime);
    if (identity.instanceId === value.instanceId) found.push(value);
  }
  if (found.length > 1) throw new DevFnError("DEVFN_RUNTIME_INVALID", "Several remote receipts claim this runtime.");
  return found[0] ?? null;
}

/**
 * A runtime of this checkout as its receipt records it. `attributed` is false
 * when the recorded runtime name does not derive the receipt's instance ID:
 * no command selecting that name reaches it, and DevFn will not guess.
 */
export interface RuntimeSummary { runtime: string; instanceId: string; state: LifecycleReceipt["state"]; profile: string; updatedAt: string; attributed: boolean }

/**
 * The runtimes of this manifest root that have a receipt, by runtime name.
 * Only stable receipts are listed (every release since receipts moved there
 * writes one); receipts of another project are skipped.
 */
export async function listRuntimeReceipts(config: DevFnConfig, root: string): Promise<RuntimeSummary[]> {
  const directory = await resolveContainedPath(root, path.join(".devfn", "receipts"), "receipt").catch(() => undefined);
  const names = directory ? await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [] as string[];
    throw error;
  }) : [];
  const runtimes: RuntimeSummary[] = [];
  for (const name of names.filter((item) => /^[0-9a-f]{12}\.json$/.test(item)).sort()) {
    const value = await parseReceipt(path.join(directory!, name), root, name.slice(0, -".json".length));
    if (!value || value.projectId !== config.project.id) continue;
    const runtime = value.runtime ?? DEFAULT_RUNTIME;
    const derived = typeof runtime === "string" ? await resolveInstanceIdentity(config.project.id, root, runtime).then((identity) => identity.instanceId, (error: unknown) => {
      // Only a recorded name that is no runtime name belongs to nobody.
      if (error instanceof DevFnError && error.code === "DEVFN_RUNTIME_INVALID") return undefined;
      throw error;
    }) : undefined;
    runtimes.push({ runtime: String(runtime), instanceId: value.instanceId, state: value.state, profile: value.profile, updatedAt: value.updatedAt, attributed: derived === value.instanceId });
  }
  return runtimes.sort((a, b) => a.runtime < b.runtime ? -1 : a.runtime > b.runtime ? 1 : 0);
}

/**
 * Every receipt of this manifest root by instance with its file, whatever
 * its project or runtime: the stable receipts, then receipts that exist only
 * under the configured runtime directory (earlier releases).
 */
export async function checkoutReceipts(config: DevFnConfig, root: string): Promise<Map<string, { receipt: LifecycleReceipt; file: string }>> {
  const found = new Map<string, { receipt: LifecycleReceipt; file: string }>();
  const directories = [
    { directory: await resolveContainedPath(root, path.join(".devfn", "receipts"), "receipt").catch(() => undefined), file: (name: string) => name, id: (name: string) => /^[0-9a-f]{12}\.json$/.test(name) ? name.slice(0, -5) : undefined },
    { directory: await resolveContainedPath(root, path.join(config.runtimeDir ?? ".devfn", "instances"), "runtimeDir").catch(() => undefined), file: (name: string) => path.join(name, "receipt.json"), id: (name: string) => /^[0-9a-f]{12}$/.test(name) ? name : undefined },
  ];
  for (const { directory, file, id } of directories) {
    if (!directory) continue;
    const names = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return [] as string[];
      throw error;
    });
    for (const name of names.sort()) {
      const instanceId = id(name);
      if (!instanceId || found.has(instanceId)) continue;
      const candidate = path.join(directory, file(name));
      const value = await parseReceipt(candidate, root, instanceId);
      if (value) found.set(instanceId, { receipt: value, file: candidate });
    }
  }
  return found;
}

/** An environment output path for one runtime: its `{runtime}` token is the runtime name. */
export const runtimeOutputPath = (output: string, runtime: string = DEFAULT_RUNTIME): string => output.replaceAll("{runtime}", runtime);

/**
 * Environment outputs every runtime of the checkout would write to the same
 * file. A named runtime refuses them before any mutation; the default runtime
 * keeps writing them as earlier releases did.
 */
export function sharedEnvironmentOutputs(config: DevFnConfig, runtime: string | undefined): string[] {
  return isNamedRuntime(runtime) ? (config.environmentOutputs ?? []).map((output) => output.path).filter((item) => !item.includes("{runtime}")) : [];
}

async function writeAtomicReceipt(target: string, receipt: LifecycleReceipt): Promise<void> {
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  const temp = `${target}.${randomUUID()}.tmp`;
  await writeFile(temp, `${JSON.stringify(receipt, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(temp, target);
}

const RUNTIME_ID = /^[0-9a-f]{32}$/;

/**
 * An entry DevFn creates in a state directory: this package's runtime-id, port registry, lifecycle locks and task journals,
 * the routing and proxy locks, the manifest trust state and the route, Caddy (also its candidate and
 * preflight configurations and the folder of its socket file), certificate, domain, tunnel and OAuth relay state, each file also as its temp
 * file and each lock also retired. Only these are held in a state directory that existed before DevFn used it.
 */
const STATE_DIRECTORY_ENTRY = [
  String.raw`^(?:runtime-id|registry\.json|trust\.json|proxy-owner\.json(?:\.new)?|proxy-routes(?:\.pending)?\.json|proxy-routes\.pending\.uncertain|proxy-supervisor\.json|caddy\.log(?:\.1)?|domains\.json|tunnels\.json|Caddyfile(?:\.candidate|\.preflight\..+)?)(?:\..+\.tmp)?$`,
  String.raw`^(?:registry\.json|routing|proxy|trust|tunnels|lifecycle-[0-9a-f]{12})\.lock(?:\.released\..+)?$`,
  "^(?:tasks|caddy|certificates|tunnels|tunnel-owners|oauth-relay)$",
].join("|");

const [EXACT_ENTRY, FOLDED_ENTRY] = [new RegExp(STATE_DIRECTORY_ENTRY), new RegExp(STATE_DIRECTORY_ENTRY, "i")];

/**
 * Whether a path in a state directory is DevFn's entry there: in DevFn's spelling, or in another case that the directory
 * itself resolves to the same entry, as where it folds case. Decided in that directory, never by platform or a parent.
 */
export async function isStateDirectoryEntry(file: string, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  const name = path.basename(file);
  // Caddy has no socket file on Windows, so a folder of this name there is not DevFn's.
  if (platform === "win32" && name.toLowerCase() === "caddy") return false;
  if (EXACT_ENTRY.test(name)) return true;
  if (!FOLDED_ENTRY.test(name)) return false;
  const swapped = [...name].map((letter) => letter === letter.toUpperCase() ? letter.toLowerCase() : letter.toUpperCase()).join("");
  const [own, other] = await Promise.all([file, path.join(path.dirname(file), swapped)].map(async (item) => await lstat(item, { bigint: true }).catch(() => undefined)));
  return own !== undefined && other !== undefined && own.dev === other.dev && own.ino === other.ino;
}

/**
 * The random identity of the runtime that owns a DevFn state directory, or
 * undefined before a start first records one. It keeps isolated resource
 * namespaces of runtimes with identical checkout paths (devcontainers, CI
 * runners) apart, and stays stable as long as the state directory does.
 */
export async function readRuntimeId(stateDir: string): Promise<string | undefined> {
  let recorded: string;
  try { recorded = (await readFile(path.join(stateDir, "runtime-id"), "utf8")).trim(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  // recordRuntimeId links only a complete, flushed identity into place.
  if (recorded === "") {
    throw new DevFnError("DEVFN_RUNTIME_INVALID", `${path.join(stateDir, "runtime-id")} is empty; DevFn never records a partial identity, so it was truncated outside DevFn. Restore it, or remove it to give isolated resource namespaces new names.`);
  }
  if (!RUNTIME_ID.test(recorded)) {
    throw new DevFnError("DEVFN_RUNTIME_INVALID", `${path.join(stateDir, "runtime-id")} is malformed; restore it, or remove it to give isolated resource namespaces new names.`);
  }
  return recorded;
}

/** A runtime identity for a state directory that has none yet; recordRuntimeId writes it. */
export function newRuntimeId(): string {
  return randomBytes(16).toString("hex");
}

/** Refuse a state directory without hard links, which its runtime identity and locks need, for an error linking there; any other error's code is returned. */
export function refuseWithoutHardLinks(stateDir: string, error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "EPERM" || code === "ENOTSUP" || code === "EOPNOTSUPP" || code === "EXDEV" || code === "ENOSYS") {
    throw new DevFnError("DEVFN_RUNTIME_INVALID", `State directory ${stateDir} does not support hard links (${code}), which DevFn state files and locks require; choose a state directory on a local filesystem with --state-dir.`);
  }
  return code;
}

/**
 * Record a runtime identity unless the state directory already has one, and
 * return the recorded one. The identity is written to a private file, flushed
 * and then linked into place, so every reader sees either no identity or a
 * complete one, and the first link wins. There is no fallback for a state
 * directory without hard links: its lifecycle and registry locks link their
 * owner records too (withFileLock), so DevFn state cannot live there at all.
 */
export async function recordRuntimeId(stateDir: string, candidate: string): Promise<string> {
  const target = path.join(stateDir, "runtime-id");
  const temp = path.join(stateDir, `runtime-id.${randomUUID()}.tmp`);
  try {
    const file = await open(temp, "wx", 0o600);
    try {
      await file.writeFile(`${candidate}\n`, "utf8");
      await file.sync();
    } finally { await file.close(); }
    await link(temp, target);
    return candidate;
  } catch (error) {
    const code = refuseWithoutHardLinks(stateDir, error);
    if (code !== "EEXIST") throw error;
  } finally { await unlink(temp).catch(() => undefined); }
  const recorded = await readRuntimeId(stateDir);
  if (!recorded) throw new DevFnError("DEVFN_RUNTIME_INVALID", `${target} could not be read.`);
  return recorded;
}

/**
 * Where a start writes a generated file of its runtime directory: the path a
 * claim checked against the directory it bound (EnvironmentOutputClaim.runtimePath).
 */
export type RuntimePath = (relative: string) => Promise<string>;

export const DEFAULT_RUNTIME_ENV = "runtime.env";

/**
 * Write the stable receipt, then its copy in the runtime directory: none when
 * runtimeCopy is false, and at the checked path when a start gives its
 * runtimePath, which refuses after the stable receipt is written (onStable
 * has then been called, so the start records its failure there). With
 * stable false only the copy is written: down writes it while its claim
 * still holds the runtime directory, and the stable receipt after the release.
 * Any other stopped receipt's copy is also written first, so the stable stopped write is the last.
 */
export async function writeReceipt(receipt: LifecycleReceipt, options: { runtimeCopy?: false | RuntimePath; stable?: false; onStable?: () => void } = {}): Promise<void> {
  const runtimeTarget = path.join(receipt.runtimeDir, "receipt.json");
  const stableTarget = await stableReceiptPath(receipt.root, receipt.instanceId);
  // A live stable receipt holds its runtime directory; once it says stopped
  // nothing does, so a stopped receipt's copy is written first.
  const stopped = receipt.state === "stopped";
  if (!stopped) await writeStable(stableTarget, receipt, options);
  if (stableTarget !== runtimeTarget && options.runtimeCopy !== false) {
    const target = options.runtimeCopy ? await options.runtimeCopy("receipt.json") : runtimeTarget;
    // A copy there of another instance's receipt means its directory is
    // reached through a link: that receipt is never replaced.
    if (!await recordsAnotherInstance(target, receipt.instanceId)) await writeAtomicReceipt(target, receipt);
  }
  if (stopped) await writeStable(stableTarget, receipt, options);
}

async function writeStable(target: string, receipt: LifecycleReceipt, options: { stable?: false; onStable?: () => void }): Promise<void> {
  if (options.stable === false) return;
  await writeAtomicReceipt(target, receipt);
  options.onStable?.();
}

async function recordsAnotherInstance(file: string, instanceId: string): Promise<boolean> {
  try {
    const value = JSON.parse(await readFile(file, "utf8")) as { instanceId?: unknown };
    return typeof value?.instanceId === "string" && value.instanceId !== instanceId;
  } catch { return false; }
}

function dotenv(value: string): string { return /^[A-Za-z0-9_./:@-]*$/.test(value) ? value : JSON.stringify(value); }

export async function writeRuntimeEnvFile(target: string, content: string, mode: number): Promise<void> {
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  const temp = `${target}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, content, { encoding: "utf8", mode, flag: "wx" });
    await chmod(temp, mode);
    await rename(temp, target);
  } finally { await unlink(temp).catch(() => undefined); }
}

/**
 * Write the environment outputs, or runtime.env in the instance's runtime
 * directory when none are declared. `write` writes a declared output (the
 * output claim attributes it); `writeDefault` journals the start's write to
 * its checked runtime.env path. A rename puts the new file in place of any
 * link at that name. `written` collects each path as soon as it is written,
 * so a failure partway still records the files that exist.
 */
export async function writeEnvironmentOutputs(root: string, runtimeDir: string, outputs: readonly EnvironmentOutput[], environment: Record<string, string>, runtime: string = DEFAULT_RUNTIME,
  options: { write?: (target: string, content: string, mode: number) => Promise<void>; writeDefault?: (content: string, mode: number) => Promise<string>; runtimePath?: RuntimePath; written?: string[] } = {}): Promise<string[]> {
  const effective = outputs.length
    ? await Promise.all(outputs.map(async (output) => ({ output, target: await resolveContainedPath(root, runtimeOutputPath(output.path, runtime), "environmentOutputs.path"), declared: true })))
    : [{ output: { path: DEFAULT_RUNTIME_ENV, format: "dotenv" as const, mode: 0o600 }, target: path.join(runtimeDir, DEFAULT_RUNTIME_ENV), declared: false }];
  const written = options.written ?? [];
  const ordered = Object.entries(environment).sort(([a], [b]) => {
    if (a < b) return -1;
    if (a > b) return 1;
    return 0;
  });
  for (const { output, target: outputPath, declared } of effective) {
    const content = output.format === "json"
      ? JSON.stringify(Object.fromEntries(ordered), null, 2) + "\n"
      : ordered.map(([key, value]) => `${key}=${dotenv(value)}`).join("\n") + "\n";
    const mode = output.mode ?? 0o600;
    if (!declared && options.writeDefault) {
      written.push(await options.writeDefault(content, mode));
      continue;
    }
    const target = !declared && options.runtimePath ? await options.runtimePath(DEFAULT_RUNTIME_ENV) : outputPath;
    if (declared && options.write) await options.write(target, content, mode);
    else if (declared) {
      await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await writeFile(target, content, { encoding: "utf8", mode });
      await chmod(target, mode);
    } else await writeRuntimeEnvFile(target, content, mode);
    written.push(target);
  }
  return written;
}
