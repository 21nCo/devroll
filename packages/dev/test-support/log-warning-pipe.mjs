import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const supervision = new URL("../dist/proxy/supervision.js", import.meta.url).href;

const openLog = `
  import assert from "node:assert/strict";
  import { errorMonitor, once } from "node:events";
  import { closeSync } from "node:fs";

  const [mode, stateDir, supervision] = process.argv.slice(1);
  const { openCaddyLog } = await import(supervision);
  const stderr = process.stderr;
  const listeners = stderr.listenerCount("error");
  const errors = [];
  stderr.on(errorMonitor, (error) => errors.push(error.code));
  let filled = false;
  if (mode === "full") {
    stderr.write(Buffer.alloc(2 * 1024 * 1024), () => { filled = true; });
  } else {
    const closed = once(process.stdin, "end");
    process.stdin.resume();
    await closed;
  }

  closeSync(await openCaddyLog(stateDir));
  if (mode === "full") {
    assert.equal(filled, false, "the reader must still be waiting to drain the pipe");
    assert.equal(stderr.listenerCount("error"), listeners + 1);
  }
  console.log("log open");
  process.once("beforeExit", () => {
    assert.equal(stderr.listenerCount("error"), listeners);
    assert.deepEqual(errors, mode === "closed" ? ["EPIPE"] : []);
    console.log("warning settled");
  });
`;

export async function checkLogWarningPipe(mode, stateDir) {
  // Nothing can be deleted in a directory that is not writable.
  for (const name of ["proxy.log", "caddy.log"]) await writeFile(path.join(stateDir, name), "");
  await chmod(stateDir, 0o500);
  const full = mode === "full";
  // Use a shell pipeline for a real OS pipe and keep its reader gated on the parent's stdin.
  const pipeline = full
    ? '"$@" 2>&1 >&3 | { IFS= read -r gate <&4; cat >/dev/null; }'
    : '"$@" 2>&1 >&3 <&4 | { exec <&-; printf "reader closed\\n" >&3; }';
  const result = run("/bin/bash", ["-o", "pipefail", "-c", `exec 3>&1 4<&0\n${pipeline}`, "fixture",
    process.execPath, "--input-type=module", "--eval", openLog, mode, stateDir, supervision], { timeout: 8_000 });
  const { child } = result;
  const release = () => child.stdin.end();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    release();
  }, 4_000);
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    output += chunk;
    if (output.includes(full ? "log open\n" : "reader closed\n")) release();
  });
  try {
    const { stdout } = await result;
    assert.equal(timedOut, false, "the log must open without unblocking the pipe first");
    assert.match(stdout, /log open\nwarning settled\n/);
  } finally {
    clearTimeout(timer);
    release();
    await chmod(stateDir, 0o700);
  }
}
