import assert from "node:assert/strict";
import { once } from "node:events";
import { access, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { mediaNames, runCapture, signalExitCodes } from "./runner.mjs";

const [directory, outputDirectory] = process.argv.slice(2);
try {
  await runCapture({
    example: directory,
    scratchParent: directory,
    outputDirectory,
    capture: async ({ appRoot, stage, signal }) => {
      const store = join(appRoot, "store");
      await writeFile(store, "test store");
      await writeFile(join(stage, mediaNames[0]), "partial");
      const server = createServer();
      server.listen(0, "127.0.0.1");
      try {
        await once(server, "listening");
        process.send({ port: server.address().port, appRoot });
        await delay(5000, undefined, { signal });
        assert.fail("expected interruption");
      } finally {
        await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
        await access(store);
      }
    },
  });
} catch (error) {
  if (!signalExitCodes[error.signal]) throw error;
  process.exitCode = signalExitCodes[error.signal];
} finally {
  process.disconnect();
}
