/** Environment variables a dev server may read on top of the supervisor's base set. */
export const DEV_ENV_ALLOWLIST = [
  "LANG", "LC_ALL", "TERM", "COLORTERM", "FORCE_COLOR", "NO_COLOR", "NODE_ENV", "NODE_OPTIONS", "NVM_DIR", "PNPM_HOME",
  "COREPACK_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY",
];
