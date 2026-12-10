import { MAX_ALLOWED_ORIGINS as maxAllowedOrigins } from "@devroll/local-daemon";

// Bind the value locally so the published declaration does not re-export a private package.
export const MAX_ALLOWED_ORIGINS = maxAllowedOrigins;
export { startDaemon, type RunningDaemon, type StartDaemonOptions } from "./daemon.js";
export { MAX_JSON_BODY_BYTES } from "./http.js";
export { MAX_FEEDBACK_BODY_BYTES, MAX_SLOT_PAGES } from "./routes.js";
