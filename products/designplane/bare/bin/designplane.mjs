#!/usr/bin/env node
// `npx designplane`: runs the Designplane command line (@designplane/cli) at this package's version. See src/launcher.ts.
import { run } from "../dist/launcher.js";

await run(new URL("../package.json", import.meta.url));
