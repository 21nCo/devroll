// Runs Vite's command line in this process, and stops it as Ctrl+C does once
// stdin closes. The capture keeps stdin open while it runs, so it closes when
// the capture exits, even when the capture is killed outright (SIGKILL) and
// never gets to stop the preview itself.
//
// Usage: node media/vite-guard.mjs <vite.js> [vite arguments...]
import { pathToFileURL } from "node:url";

const [vite, ...args] = process.argv.slice(2);
process.argv = [process.argv[0], vite, ...args];
process.stdin.on("end", () => process.kill(process.pid, "SIGINT"));
process.stdin.resume();
await import(pathToFileURL(vite).href);
