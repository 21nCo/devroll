#!/usr/bin/env node
import { runDevfn } from "../dist/launcher.js";

await runDevfn(new URL("../package.json", import.meta.url));
