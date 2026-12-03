import { fork } from "node:child_process";
import { addAbortListener } from "node:events";
import { cp, realpath, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { childExit, stopVite, untilAborted } from "./processes.mjs";
import { mediaNames, runCapture, signalExitCodes } from "./runner.mjs";

const example = await realpath(fileURLToPath(new URL("../../vite-react/", import.meta.url)));
const workspace = fileURLToPath(new URL("../../../../../", import.meta.url));
const serverFile = fileURLToPath(new URL("./vite-server.mjs", import.meta.url));
const recordFile = fileURLToPath(new URL("./record.mjs", import.meta.url));
function spawnOptions(root) {
  return {
    stdio: ["ignore", "inherit", "inherit", "ipc"],
    execArgv: [],
    detached: true,
    env: { ...process.env, TMPDIR: root },
  };
}

async function withVite(root, signal, use) {
  const child = fork(serverFile, [root, example, workspace], spawnOptions(root));
  const exited = childExit(child);
  const readySignal = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  let status;
  try {
    const origin = await untilAborted(() => new Promise((resolve, reject) => {
      child.once("message", ({ port }) => resolve(`http://127.0.0.1:${port}`));
      void exited.then(({ error }) => reject(error ?? new Error("Capture Vite server exited before it was ready")));
    }), readySignal);
    await use(origin);
  } finally {
    status = await stopVite(child, exited);
  }
  if (status.error) throw status.error;
  if (status.code !== 0) throw new Error(`Capture Vite server did not exit cleanly (${status.signal ?? status.code})`);
}

async function record(origin, root, stage, signal) {
  signal.throwIfAborted();
  const child = fork(recordFile, [origin, root, stage], spawnOptions(root));
  const listener = addAbortListener(signal, () => {
    if (child.connected) child.send("stop", () => {});
  });
  try {
    const { error, code, signal: stoppedBy } = await childExit(child);
    signal.throwIfAborted();
    if (error) throw error;
    if (code !== 0) throw new Error(`Capture recorder did not exit cleanly (${stoppedBy ?? code})`);
  } finally {
    listener[Symbol.dispose]();
  }
}

try {
  const [outputDirectory, ...rest] = process.argv.slice(2);
  if (!outputDirectory || rest.length) throw new Error("Usage: node media/capture.mjs <new-output-directory>");
  await runCapture({
    example,
    outputDirectory: resolve(outputDirectory),
    capture: async ({ appRoot, stage, signal }) => {
      for (const entry of ["package.json", "index.html", "src"]) {
        signal.throwIfAborted();
        await cp(join(example, entry), join(appRoot, entry), { recursive: true });
      }
      await symlink(join(example, "node_modules"), join(appRoot, "node_modules"), "dir");
      signal.throwIfAborted();
      await withVite(appRoot, signal, (origin) => record(origin, appRoot, stage, signal));
    },
  });
  console.log(`Wrote ${mediaNames.join(", ")} to ${resolve(outputDirectory)}`);
} catch (error) {
  console.error(error.message);
  process.exitCode = signalExitCodes[error.signal] ?? 1;
}
