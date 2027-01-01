import { defaultHomesFile } from "@devroll/iteration/server";

/** Environment variables a dev server may read on top of the supervisor's base set. */
export const DEV_ENV_ALLOWLIST = [
  "LANG", "LC_ALL", "TERM", "COLORTERM", "FORCE_COLOR", "NO_COLOR", "NODE_ENV", "NODE_OPTIONS", "NVM_DIR", "PNPM_HOME",
  "COREPACK_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY",
];

/** Names another file of agent logins, so that a preview can offer other logins than the user's own list. */
export const AGENTS_FILE_ENV = "DESIGNPLANE_AGENTS_FILE";

/** The file of agent logins; the user's own, shared by every Devroll tool, unless the environment names another. */
export function agentsFile(env: NodeJS.ProcessEnv = process.env): string {
  return env[AGENTS_FILE_ENV] || defaultHomesFile();
}
