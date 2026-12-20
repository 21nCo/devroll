import { createRequire } from "node:module";
import { dirname, join } from "node:path";

/** The review app this package ships: `dist/web`, copied from @diffpanel/web by the build. It holds the page and the export renderer. */
export const webDirectory = join(dirname(createRequire(import.meta.url).resolve("@diffpanel/cli/package.json")), "dist", "web");
