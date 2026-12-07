import { resolve } from "node:path";
import { checkPublisher, mediaNames, stageMedia } from "./runner.mjs";

const usage = "Usage: pnpm capture:media [http://127.0.0.1:<port>/] <new-output-directory>";
const exitCodes = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };
const interruption = new AbortController();
const handlers = Object.entries(exitCodes).map(([name, code]) => [name, () => {
  interruption.abort(Object.assign(new Error(`Capture interrupted by ${name}`), { exitCode: code }));
}]);
for (const [name, handle] of handlers) process.on(name, handle);

// With a URL, captures against a preview the caller runs. Without one, starts a
// disposable preview of the React example, captures against it and stops it,
// answering the comment through `iterbar mcp`.
function parseArgs(args) {
  if (args.length === 1 && args[0]) return { folder: args[0] };
  const [url, folder, ...rest] = args;
  const preview = URL.parse(url ?? "");
  if (!folder || rest.length || !preview?.port || preview.href !== `http://127.0.0.1:${preview.port}/`) throw new Error(usage);
  return { preview, folder };
}

let deadline;
let timeout;
try {
  const { preview, folder } = parseArgs(process.argv.slice(2));
  // The preview's own startup (up to 60 seconds) has a budget of its own.
  timeout = preview ? 75_000 : 150_000;
  deadline = AbortSignal.timeout(timeout);
  const signal = AbortSignal.any([interruption.signal, deadline]);
  const { record } = await import("./record.mjs");
  const capture = (url, agent) => stageMedia(folder, signal, async (stage) => {
    await checkPublisher(stage);
    await record(url, stage, signal, agent);
  });
  if (preview) {
    await capture(preview);
  } else {
    const [{ withPreview }, { mcpAgent }] = await Promise.all([import("./preview.mjs"), import("./agent.mjs")]);
    await withPreview(signal, async ({ url, root }) => {
      const agent = await mcpAgent(root, signal);
      try {
        await capture(url, agent);
      } finally {
        await agent.close();
      }
    });
  }
  console.log(`Wrote ${mediaNames.join(", ")} to ${resolve(folder)}`);
} catch (error) {
  const reason = interruption.signal.reason ?? (deadline?.aborted ? new Error(`Capture timed out after ${timeout / 1000} seconds`) : error);
  console.error(reason.message);
  process.exitCode = reason.exitCode ?? 1;
} finally {
  for (const [name, handle] of handlers) process.off(name, handle);
}
