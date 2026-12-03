import childProcess from "node:child_process";
import { addAbortListener } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

export function childExit(child) {
  return new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
    child.on("error", (error) => {
      if (!child.pid) resolve({ error });
    });
  });
}

function signalChild(child, signal, detached) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (detached) process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}

export async function stopVite(child, exited, grace = 10_000) {
  if (child.connected) child.send("stop", () => {});
  const term = setTimeout(() => signalChild(child, "SIGTERM", true), grace);
  const kill = setTimeout(() => signalChild(child, "SIGKILL", true), grace * 2);
  try {
    return await exited;
  } finally {
    clearTimeout(term);
    clearTimeout(kill);
  }
}

export async function untilAborted(operation, signal) {
  signal.throwIfAborted();
  let listener;
  try {
    const abort = new Promise((_, reject) => {
      listener = addAbortListener(signal, () => reject(signal.reason));
    });
    return await Promise.race([operation(), abort]);
  } finally {
    listener[Symbol.dispose]();
  }
}

// Run in a dedicated recorder process. Playwright launches Chromium and
// FFmpeg in separate POSIX process groups. Keep their ChildProcess handles
// so a stalled close can stop both groups and wait for the pipes to close.
export async function recordWithOwnedProcesses(record, signal) {
  const spawn = childProcess.spawn;
  const children = new Map();
  let stopping = false;
  childProcess.spawn = function (file, args, options) {
    if (stopping) throw new Error("The media recorder is shutting down");
    const child = spawn.call(this, file, args, options);
    if (child.pid) {
      const closed = new Promise((resolve) => child.once("close", resolve));
      children.set(child, { closed, detached: (options ?? args)?.detached });
      void closed.then(() => children.delete(child));
    }
    return child;
  };

  try {
    return await untilAborted(record, signal);
  } finally {
    stopping = true;
    await Promise.all([...children].map(async ([child, { closed, detached }]) => {
      signalChild(child, "SIGTERM", detached);
      const stillRunning = await Promise.race([closed.then(() => false), delay(250, true, { ref: false })]);
      if (stillRunning) signalChild(child, "SIGKILL", detached);
      await closed;
    }));
  }
}
