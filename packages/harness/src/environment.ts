import { checkEnvAllowlist } from "./safety.js";

/** Names every agent process may inherit. API keys and markers of an enclosing agent session are not among them. */
const INHERITED = [
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "TERM", "TMPDIR", "TZ",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
  "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS",
];

export interface AgentEnvironmentInput {
  /** The variable the CLI reads its home directory from, such as `CLAUDE_CONFIG_DIR`. */
  readonly homeVariable: string;
  /** `null` leaves the variable unset, so the CLI uses its default home. */
  readonly home: string | null;
  readonly envAllowlist: readonly string[];
  readonly source?: NodeJS.ProcessEnv;
}

export function buildAgentEnvironment(input: AgentEnvironmentInput): Record<string, string> {
  const source = input.source ?? process.env;
  const names = new Set([...INHERITED, ...Object.keys(source).filter((name) => name.startsWith("LC_")), ...checkEnvAllowlist(input.envAllowlist)]);
  const environment: Record<string, string> = Object.create(null);
  for (const name of names) {
    if (name === input.homeVariable || !Object.hasOwn(source, name)) continue;
    const value = source[name];
    if (typeof value === "string") environment[name] = value;
  }
  if (input.home !== null) environment[input.homeVariable] = input.home;
  return environment;
}

/** Node includes enumerable prototype properties and implicitly copies NODE_V8_COVERAGE unless shadowed. */
export function spawnEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = Object.assign(Object.create(null), source);
  if (!Object.hasOwn(env, "NODE_V8_COVERAGE")) Object.defineProperty(env, "NODE_V8_COVERAGE", { value: undefined });
  return env;
}
