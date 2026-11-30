#!/usr/bin/env node
// `npx diffpanel`: runs the Diffpanel command line (@diffpanel/cli) at this package's version. See src/launcher.ts.
import { run } from "../dist/launcher.js";

await run(new URL("../package.json", import.meta.url));
