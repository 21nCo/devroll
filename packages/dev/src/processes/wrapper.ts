import { spawn } from "node:child_process";
import { constants } from "node:os";

import { drainOwnProcessGroup, stopDisconnectedGroup } from "./group.js";
import { createStreamingRedactor } from "./redaction.js";

function requiredJson(name: string): unknown {
  const raw = process.env[name];
  if (!raw) throw new Error(`Missing ${name}.`);
  return JSON.parse(raw) as unknown;
}

interface GroupLaunch {
  mode: "stream" | "bounded" | "service";
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  birthSignature: string;
}

// The supervisor opens this gate only after it recorded this process's
// identity. If it dies first, the channel closes and the command never runs,
// so a launch without a recorded identity proves nothing of it started.
// Without the channel there is no gate, so the command never runs.
if (!process.send) {
  process.stderr.write("The DevFn process wrapper requires its launch gate channel.\n");
  process.exit(1);
}
const opened = await new Promise<"start" | GroupLaunch | undefined>((resolve) => {
  process.once("message", message => resolve(message as "start" | GroupLaunch));
  process.once("disconnect", () => resolve(undefined));
});
process.removeAllListeners("message");
process.removeAllListeners("disconnect");
if (!opened || !process.connected) process.exit(1);
const launch = opened === "start" ? undefined : opened;
if (process.argv[2] === "--group") {
  if (!launch?.birthSignature || !["bounded", "stream", "service"].includes(launch.mode)) process.exit(1);
} else if (launch) process.exit(1);
const command = launch ? [launch.command, ...launch.args] : requiredJson("DEVFN_WRAPPED_COMMAND");
const keys = launch ? [] : requiredJson("DEVFN_REDACT_KEYS");
if (!Array.isArray(command) || command.length === 0 || !command.every((item) => typeof item === "string")) throw new Error("Invalid wrapped command.");
if (!Array.isArray(keys) || !keys.every((item) => typeof item === "string")) throw new Error("Invalid redaction keys.");

let stopping = false;
const onTerm = () => { stopping = true; };
if (process.platform !== "win32") process.on("SIGTERM", onTerm);
if (!launch) process.disconnect();
else if (launch.mode !== "service") {
  process.once("disconnect", () => { void stopDisconnectedGroup(launch.birthSignature); });
}

const drainMs = Number(process.env.DEVFN_WRAPPER_DRAIN_MS ?? Number.NaN);
const discard = process.env.DEVFN_DISCARD_OUTPUT === "1";
const environment = { ...process.env };
delete environment.DEVFN_WRAPPED_COMMAND;
delete environment.DEVFN_REDACT_KEYS;
delete environment.DEVFN_WRAPPER_DRAIN_MS;
delete environment.DEVFN_DISCARD_OUTPUT;
const secrets = [...new Set((keys as string[]).map((key) => environment[key]).filter((value): value is string => typeof value === "string" && value.length > 0))].sort((a, b) => b.length - a.length);
if (discard) process.stdout.write("[DevFn] Output of this command is not kept: it may carry secret values DevFn cannot redact.\n");
const child = spawn(command[0], command.slice(1), launch
  ? { env: Object.assign(Object.create(null), launch.env), stdio: "inherit" }
  : { env: environment, stdio: ["ignore", discard ? "ignore" : "pipe", discard ? "ignore" : "pipe"], windowsHide: true });
if (launch?.mode === "stream") child.once("spawn", () => process.send!({ started: true }, () => {}));

/** Forward output, redacted; the returned function flushes what is held back. */
function pipeRedacted(stream: NodeJS.ReadableStream, destination: NodeJS.WritableStream): () => void {
  if (secrets.length === 0) { stream.pipe(destination, { end: false }); return () => undefined; }
  const redactor = createStreamingRedactor(secrets, (value) => destination.write(value));
  let ended = false;
  const end = () => { if (!ended) { ended = true; redactor.end(); } };
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => redactor.push(chunk));
  stream.on("end", end);
  return end;
}

const flushes = launch || discard ? [] : [pipeRedacted(child.stdout!, process.stdout), pipeRedacted(child.stderr!, process.stderr)];
// Node ignores SIGPIPE and SIGXFSZ and opens its inspector on SIGUSR1, so
// the wrapper never sends itself those. Whatever becomes of a signal it does
// send itself, its exit code reports a command a signal ended as failed.
const unmirrored = new Set<NodeJS.Signals>(["SIGPIPE", "SIGXFSZ", "SIGUSR1"]);
let closed = false;
const finish = async (code: number | null, signal: NodeJS.Signals | null) => {
  if (closed) return;
  closed = true;
  if (launch && process.connected) {
    process.send!({ code, signal }, () => {});
    // The bounded runner ends the group immediately, after it has the result.
    if (launch.mode === "bounded") return;
  }
  if (process.platform !== "win32") await drainOwnProcessGroup(() => stopping || launch?.mode === "stream");
  process.off("SIGTERM", onTerm);
  process.removeAllListeners("disconnect");
  if (!signal) { process.exitCode = code ?? 1; return; }
  process.exitCode = 128 + (constants.signals[signal] ?? 0);
  if (!unmirrored.has(signal)) process.kill(process.pid, signal);
};
child.once("error", (error: NodeJS.ErrnoException) => {
  if (launch && process.connected) {
    closed = true;
    const { message, code, errno, syscall, path } = error;
    process.send!({ error: { message, code, errno, syscall, path } }, () => process.exit(1));
  } else { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
});
child.once("close", (code, signal) => { void finish(code, signal); });
// A process the command left behind can hold its output open after the
// command exits. With a drain limit the wrapper then stops waiting for that
// output and exits, so its caller can stop what remains of its group.
if (Number.isInteger(drainMs) && drainMs >= 0) {
  child.once("exit", (code, signal) => {
    setTimeout(() => {
      if (closed) return;
      child.stdout?.destroy();
      child.stderr?.destroy();
      for (const flush of flushes) flush();
      void finish(code, signal);
    }, drainMs).unref();
  });
}
