import { resolve } from "node:path";
import { checkPublisher, mediaNames, stageMedia } from "./runner.mjs";

const exitCodes = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };
const timeout = 75_000;
const interruption = new AbortController();
const deadline = AbortSignal.timeout(timeout);
const handlers = Object.entries(exitCodes).map(([name, code]) => [name, () => {
  interruption.abort(Object.assign(new Error(`Capture interrupted by ${name}`), { exitCode: code }));
}]);
for (const [name, handle] of handlers) process.on(name, handle);

try {
  const [url, folder, ...rest] = process.argv.slice(2);
  const preview = URL.parse(url ?? "");
  if (!folder || rest.length || !preview?.port || preview.href !== `http://127.0.0.1:${preview.port}/`) {
    throw new Error("Usage: pnpm capture:media http://127.0.0.1:<port>/ <new-output-directory>");
  }
  const signal = AbortSignal.any([interruption.signal, deadline]);
  const { record } = await import("./record.mjs");
  await stageMedia(folder, signal, async (stage) => {
    await checkPublisher(stage);
    await record(preview, stage, signal);
  });
  console.log(`Wrote ${mediaNames.join(", ")} to ${resolve(folder)}`);
} catch (error) {
  const reason = interruption.signal.reason ?? (deadline.aborted ? new Error(`Capture timed out after ${timeout / 1000} seconds`) : error);
  console.error(reason.message);
  process.exitCode = reason.exitCode ?? 1;
} finally {
  for (const [name, handle] of handlers) process.off(name, handle);
}
