import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { exactLocalName, isCredentialKey, loadDevFnPolicy, resolveContainedPath, type DevFnConfig } from "../config/index.js";
import { defaultRemoteHostname, remoteNameConflict } from "../config/schema.js";
import { localRouteHostname, resolveEndpointTemplates } from "../core/endpoints.js";
import { withLocalNames } from "../core/orchestrator.js";
import { createPlan } from "../core/planner.js";
import { DevFnError, type RoutingIdentity } from "../core/types.js";
import { resolveAdapterCommand } from "../processes/adapters.js";

const supportedInstalls = [
  { lock: "package-lock.json", argv: ["npm", "ci", "--no-audit", "--no-fund"] },
  { lock: "npm-shrinkwrap.json", argv: ["npm", "ci", "--no-audit", "--no-fund"] },
  { lock: "pnpm-lock.yaml", argv: ["corepack", "pnpm", "install", "--frozen-lockfile"] },
] as const;
export const REMOTE_HEARTBEAT_TIMEOUT_MS = 1_600;
const unsupportedLocks = ["yarn.lock", "bun.lock", "bun.lockb"];

function unsupported(reason: string): never {
  throw new DevFnError("DEVFN_REMOTE_UNSUPPORTED", `${reason} Run devroll up locally.`);
}

async function regular(root: string, relative: string): Promise<boolean> {
  const entry = await lstat(path.join(root, relative)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!entry) return false;
  if (!entry.isFile() || entry.isSymbolicLink()) unsupported(`Remote preview requires a regular ${relative} file.`);
  return true;
}

export async function frozenInstall(root: string) {
  const locks = await Promise.all(supportedInstalls.map(({ lock }) => regular(root, lock)));
  const enabled = supportedInstalls.filter((_install, index) => locks[index]);
  if (enabled.length !== 1 || (await Promise.all(unsupportedLocks.map((lock) => regular(root, lock)))).some(Boolean)) {
    unsupported("Remote preview requires exactly one supported npm or pnpm lockfile.");
  }
  if (!await regular(root, "package.json")) unsupported("Remote preview needs a package.json.");
  const install = enabled[0]!;
  const manifest = JSON.parse(await readFile(path.join(root, "package.json"), "utf8")) as { packageManager?: unknown };
  if (manifest.packageManager !== undefined && (typeof manifest.packageManager !== "string" ||
    !manifest.packageManager.startsWith(install.lock === "pnpm-lock.yaml" ? "pnpm@" : "npm@"))) {
    unsupported("The selected lockfile does not match the declared package manager.");
  }
  return install;
}

export async function remoteProfile(
  config: DevFnConfig, root: string, manifest: string, profile: string | undefined,
  localNames: Readonly<Record<string, string>>, identity: RoutingIdentity,
) {
  const manifestRelative = path.relative(root, manifest);
  root = await realpath(root);
  const requested = profile ?? config.defaultProfile ?? "default";
  const selected = config.profiles[requested];
  if (!selected?.remote) unsupported(`Profile ${requested} does not opt in to remote preview.`);
  if (selected.services?.length || selected.tunnel || Object.keys(selected.resources ?? {}).length ||
    Object.keys(config.resources ?? {}).length) {
    unsupported("Remote preview cannot run Docker, additional services, tunnels or resource providers.");
  }
  const named = withLocalNames(config, requested, localNames, true);
  const plan = createPlan(named.config, requested);
  const { process, port, restartOn = [] } = selected.remote;
  const spec = config.processes?.[process];
  if (!spec || plan.nodes.length !== 1 || plan.nodes[0]?.name !== process || plan.nodes[0].kind !== "process" ||
    plan.nodes[0].task || spec.dependsOn?.length || spec.resources?.length) {
    unsupported("Remote preview requires one native process without dependencies or tasks.");
  }
  if (!["command", "npm", "pnpm"].includes(spec.adapter) || spec.artifacts || spec.exposure === "public" ||
    spec.secretEnv?.length || spec.envAllowlist?.length ||
    Object.keys({ ...selected.environment, ...spec.env }).some(isCredentialKey)) {
    unsupported("Remote preview cannot use sign-in, credentials, inherited environment or this process adapter.");
  }
  const routes = Object.entries(named.config.hostnames ?? {}).filter(([, value]) => !value.profiles || value.profiles.includes(requested));
  const route = routes[0]?.[1];
  const portSpec = config.ports?.[port];
  if (!plan.proxy || plan.portNames.length !== 1 || plan.portNames[0] !== port ||
    !portSpec || portSpec.exposure === "public" || portSpec.protocol === "udp" || portSpec.exact ||
    routes.length !== 1 || !route || route.target !== port || route.domain || route.tls !== "internal" ||
    (route.path !== undefined && route.path !== "/") || route.match === "exact" || route.stripPrefix) {
    unsupported("Remote preview needs one private HTTP port and one local HTTPS route at the root path.");
  }
  if (spec.health?.type === "command" || spec.health?.type === "log" ||
    (spec.health?.type === "http" && spec.health.url)) {
    unsupported("Remote preview requires a readiness check on its local HTTP port.");
  }
  const routeName = routes[0]![0];
  const suffix = (await loadDevFnPolicy(root, config.policy))?.policy.hostnameSuffix;
  const localHostname = localRouteHostname(route, routeName, config.project.id, identity.instanceId, suffix);
  const remoteNameField = `profiles.${requested}.remote.name`;
  const remoteName = exactLocalName(selected.remote.name ?? defaultRemoteHostname(localHostname), remoteNameField);
  const hostname = `${remoteName}.localhost`;
  const conflict = remoteNameConflict(hostname, [localHostname, ...Object.entries(config.hostnames ?? {})
    .filter(([, local]) => !local.domain)
    .map(([key, local]) => localRouteHostname(local, key, config.project.id, identity.instanceId, suffix))]);
  if (conflict) throw new DevFnError("DEVFN_RUNTIME_INVALID", conflict);
  const remoteConfig = withLocalNames(config, requested, { [routeName]: remoteName }, true).config;
  await resolveContainedPath(root, manifestRelative, "manifest");
  const effectiveManifest = manifestRelative.split(path.sep).join("/");
  const cwd = path.relative(root, await resolveContainedPath(root, spec.cwd ?? ".", "remote process cwd")).split(path.sep).join("/") || ".";
  const refresh = await Promise.all(restartOn.map(async (file) =>
    path.relative(root, await resolveContainedPath(root, file, "remote restart file")).split(path.sep).join("/")));
  const install = await frozenInstall(root);
  const build = (remotePort: number) => {
    const resolved = resolveEndpointTemplates({ config: remoteConfig, plan, ownerId: identity.instanceId,
      ports: { [port]: remotePort }, routingIdentity: identity });
    const node = resolved.nodes[process]!;
    const argv = resolveAdapterCommand({ ...spec, command: node.command, script: node.script });
    if (!argv[0] || ["sh", "bash", "zsh", "fish", "cmd", "powershell", "docker", "sudo"].includes(path.basename(argv[0]))) {
      unsupported("Remote preview requires direct arguments for one native program.");
    }
    return {
      argv: argv as [string, ...string[]],
      cwd,
      env: { ...node.environment, ...(portSpec.env ? { [portSpec.env]: String(remotePort) } : {}), PORT: String(remotePort) },
      port: remotePort,
    };
  };
  build(49152);
  const readiness = route.health ?? (spec.health?.type === "http" ? spec.health : undefined);
  return {
    plan, config: remoteConfig, names: named.names, hostname, install,
    manifest: effectiveManifest,
    restartOn: new Set([effectiveManifest, install.lock, "package.json", ...refresh]),
    readinessPath: readiness?.path ?? "/",
    readinessStatus: readiness ? readiness.expectedStatus ?? 200 : undefined,
    startupReadinessTimeoutMs: readiness?.timeoutMs ?? REMOTE_HEARTBEAT_TIMEOUT_MS,
    portName: port,
    processName: process,
    build,
  };
}
