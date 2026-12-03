import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { recordWithOwnedProcesses } from "./processes.mjs";

if (process.argv[2] === "stall") {
  process.on("SIGTERM", () => {});
  process.on("message", () => {});
  process.on("disconnect", () => process.exit(1));
  setTimeout(() => process.exit(1), 3_000);
  process.send("ready");
} else {
  const controller = new AbortController();
  await assert.rejects(recordWithOwnedProcesses(async () => {
    const file = fileURLToPath(import.meta.url);
    const encoder = childProcess.spawn(process.execPath, [file, "stall"], { detached: true, stdio: ["ignore", "ignore", "inherit", "ipc"] });
    await once(encoder, "message");
    process.send(encoder.pid);
    controller.abort(new Error("Test recording deadline"));
    await new Promise(() => {});
  }, controller.signal), /Test recording deadline/);
  process.disconnect();
}
