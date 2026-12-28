import { assertKind } from "./cli-version.js";
import { HarnessError } from "./errors.js";
import { checkEnvAllowlist } from "./safety.js";
import type { KnownAgentKind as Kind } from "./types.js";
import { asRecord, parseJsonLine } from "./values.js";

export type Platform = "linux" | "darwin" | "win32";
export type HomeInput = Readonly<{
  kind: Kind;
  platform: Platform;
  home: string | null;
  source: Readonly<Record<string, string | undefined>>;
  allow?: readonly string[];
}>;
export type Identity = {
  signedIn: boolean;
  ownLogin: boolean;
  method: string | null;
  email: string | null;
  organization: string | null;
  plan: string | null;
};

const HOMES = { codex: "CODEX_HOME", "claude-code": "CLAUDE_CONFIG_DIR" };
const CLAUDE_TOOLS = /^CLAUDE_CODE_USE_(NATIVE_FILE_SEARCH|POWERSHELL_TOOL|COWORK_PLUGINS|CCR_V2)$/;
const CLAUDE_AUTH = /^CLAUDE_CODE_(?:(OAUTH|API_KEY|GATEWAY|HOST|FEDERATION|SDK_HAS|ACCOUNT|ORGANIZATION|WEBSOCKET_AUTH)_|CLIENT_KEY|SESSION_ACCESS_TOKEN$|CUSTOM_OAUTH_URL$)/;

/** Classifies provenance for the host. This does not grant permission to inherit a variable. */
export function credentialRole(kind: Kind, name: string): "home" | "credential" | "switch" | "inert" | "unreported" | "other" {
  assertKind(kind);
  if (typeof name !== "string") throw new HarnessError("HARNESSFN_INVALID_OPTION", "Invalid credential name.");
  const key = name.toUpperCase();
  if (key === HOMES[kind]) return "home";
  if (kind === "codex") {
    if (key === "OPENAI_API_KEY") return "inert";
    if (key === "CODEX_API_KEY") return "unreported";
    return /^(OPENAI_|CODEX_.*(KEY|TOKEN|AUTH|FEDERATION|IDENTITY))/.test(key) ? "credential" : "other";
  }
  if (CLAUDE_TOOLS.test(key) || /^ANTHROPIC_(MODEL$|SMALL_FAST_MODEL$|DEFAULT_|CUSTOM_MODEL_OPTION|BETAS$|LOG$)/.test(key)) return "other";
  if (key.startsWith("CLAUDE_CODE_USE_")) return "switch";
  return key.startsWith("ANTHROPIC_") || CLAUDE_AUTH.test(key) ? "credential" : "other";
}

const COMMON = new Set(["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "TERM", "TZ", "TMPDIR"]);
const WINDOWS = new Set(["SYSTEMROOT", "COMSPEC", "TEMP", "TMP", "PATHEXT", "USERPROFILE", "APPDATA", "LOCALAPPDATA"]);
const LOCALE = /^LC_(ALL|CTYPE|COLLATE|MESSAGES|MONETARY|NUMERIC|TIME|PAPER|NAME|ADDRESS|TELEPHONE|MEASUREMENT|IDENTIFICATION|RESPONSE)$/;
const RUNTIME = /^(?:LD_|DYLD_|NODE_|NPM_|BUN_|DENO_|VITE_|PYTHON|RUBY|GEM_|PERL|JAVA_|_JAVA_|JDK_|GIT_|GCONV_|SSL_|OPENSSL_|ELECTRON_|XDG_|DOTNET_|__)/;
const SHELL_CONTROL = /^(?:BASH_|ZDOTDIR$|ENV$|IFS$|CDPATH$|SHELLOPTS$|BASHOPTS$|PROMPT_COMMAND$|PS[0-4]$)/;
const PRIVATE = /(?:^|_)(?:PROXY|AUTH|CREDENTIALS?|PASSWORD|SECRET|TOKEN|KEY|HOOKS?|SESSION|API|ENDPOINT|BASE_URL)(?:_|$)/;

function allowedExtra(kind: Kind, key: string): boolean {
  if (RUNTIME.test(key) || SHELL_CONTROL.test(key) || /^(AWS_|AZURE_|GOOGLE_|GCP_|CLOUDSDK_|OUTRIGHT_|SSH_)/.test(key)) return false;
  if (/^(OPENAI_|CODEX_|ANTHROPIC_|CLAUDE)/.test(key)) {
    if (/(?:^|_)(?:HOOKS?|SESSION|PROXY)(?:_|$)/.test(key)) return false;
    const role = credentialRole(kind, key);
    return role === "credential" || role === "switch" || role === "unreported";
  }
  return !PRIVATE.test(key);
}

function assertPlatform(platform: Platform): void {
  if (platform !== "linux" && platform !== "darwin" && platform !== "win32") {
    throw new HarnessError("HARNESSFN_UNSUPPORTED_PLATFORM", "Unsupported CLI platform.");
  }
}

export function assertDirectory(platform: Platform, directory: string): void {
  assertPlatform(platform);
  const absolute = platform === "win32" ? /^(?:[a-z]:[\\/]|\\\\[^\\/?.][^\\/]*\\[^\\/]+)/i : /^\//;
  if (typeof directory !== "string" || directory.includes("\0") || !absolute.test(directory)) {
    throw new HarnessError("HARNESSFN_INVALID_OPTION", "An absolute CLI directory is required.");
  }
}

export function cliEnvironment(input: HomeInput): Record<string, string> {
  assertKind(input?.kind);
  const { kind, home, source, platform, allow = [] } = input;
  const windows = platform === "win32";
  assertPlatform(platform);
  if (!asRecord(source) || !Array.isArray(allow)) throw new HarnessError("HARNESSFN_INVALID_OPTION", "Invalid CLI environment.");
  if (home !== null) assertDirectory(platform, home);
  const canonical = (name: string) => windows ? name.toUpperCase() : name;
  const extras = new Set(checkEnvAllowlist(allow).map(canonical));
  const seen = new Set<string>();
  const env: Record<string, string> = Object.create(null);
  for (const [name, value] of Object.entries(source)) {
    const key = canonical(name);
    if (seen.has(key)) throw new HarnessError("HARNESSFN_INVALID_OPTION", "Duplicate CLI environment name.");
    seen.add(key);
    const base = COMMON.has(key) || LOCALE.test(key) || (windows && WINDOWS.has(key));
    if (!base && !(home === null && extras.has(key) && allowedExtra(kind, key.toUpperCase()))) continue;
    if (value === undefined) continue;
    if (typeof value !== "string" || value.includes("\0")) throw new HarnessError("HARNESSFN_INVALID_OPTION", "Invalid environment value.");
    env[name] = value;
  }
  if (home !== null) env[HOMES[kind]] = home;
  return env;
}

export function identityArgs(kind: Kind): readonly string[] {
  assertKind(kind);
  return kind === "codex" ? ["login", "status"] : ["auth", "status", "--json"];
}

const METHODS = new Map([
  ["ChatGPT", "chatgpt"], ["workload identity", "workload-identity"],
  ["an API key", "api-key"], ["access token", "access-token"], ["personal access token", "personal-access-token"],
  ["Amazon Bedrock API key", "bedrock-api-key"], ["Amazon Bedrock AWS access keys", "bedrock-access-keys"],
]);

const controlCharacters = new RegExp(String.raw`[\x00-\x1f\x7f]+`, "g");

function display(value: unknown): string | null {
  return typeof value === "string" ? value.replace(controlCharacters, " ").trim().slice(0, 200) || null : null;
}

/** Only an isolated probe can establish that a login belongs to a selected home. */
export function parseLogin(kind: Kind, output: string): Identity | null {
  assertKind(kind);
  if (typeof output !== "string" || Buffer.byteLength(output) > 64 * 1024) return null;
  if (kind === "codex") {
    const empty: Identity = { signedIn: false, ownLogin: false, method: null, email: null, organization: null, plan: null };
    const line = output.trim();
    if (line === "Not logged in") return empty;
    const match = /^Logged in using ([a-zA-Z ]+?)(?: - (\S+))?$/.exec(line);
    if (!match) return null;
    const method = METHODS.get(match[1]);
    if (!method || (match[2] && !method.endsWith("api-key"))) return null;
    return { ...empty, signedIn: true, ownLogin: method !== "workload-identity", method };
  }
  const status = parseJsonLine(output);
  if (typeof status?.loggedIn !== "boolean") return null;
  const managed = status.authMethod === "api_key" && status.apiKeySource === "/login managed key";
  return {
    signedIn: status.loggedIn,
    ownLogin: status.loggedIn && (status.authMethod === "claude.ai" || managed),
    method: display(status.authMethod),
    email: display(status.email),
    organization: display(status.orgName),
    plan: display(status.subscriptionType),
  };
}
