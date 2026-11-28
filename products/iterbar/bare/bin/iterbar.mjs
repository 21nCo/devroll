#!/usr/bin/env node
// `npx iterbar`: runs the Iterbar command line (@iterbar/cli) at this package's version. See src/launcher.ts.
import { run } from "../dist/launcher.js";

await run(new URL("../package.json", import.meta.url));
