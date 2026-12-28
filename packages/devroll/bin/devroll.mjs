#!/usr/bin/env node
import { run } from "../dist/launcher.js";

await run(new URL("../package.json", import.meta.url));
