import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { processExists, processGroupStatus, processIdentityStatus, stopProcessGroup } from "@devroll/dev/processes";
import { describe, expect, it, vi } from "vitest";

import { runProcessGroup } from "../src/bounded-process.js";
import { ProcessCleanupError } from "../src/errors.js";
import { runCommand } from "../src/process.js";

vi.mock("@devroll/dev/processes", async importOriginal => {
  const actual = await importOriginal<typeof import("@devroll/dev/processes")>();
  return { ...actual, processIdentityStatus: vi.fn(actual.processIdentityStatus) };
});

async function withFixture(run: (directory: string, script: string) => Promise<void>) {
  const directory = await mkdtemp(path.join(tmpdir(), "devroll-group-"));
  const record = path.join(directory, "pid");
  const script = `
    const fs = require("node:fs");
    const directory = ${JSON.stringify(directory)};
    fs.writeFileSync(directory + "/command", String(process.pid));
    const lifetime = setInterval(() => { if (!fs.existsSync(directory)) process.exit(); }, 25);
    setTimeout(() => process.exit(1), 15000).unref();
    const start = () => {
      const helper = require("node:child_process").spawn(process.execPath, ["-e",
        "setInterval(() => { if (!require('node:fs').existsSync(process.argv[1])) process.exit(); }, 25); setTimeout(() => process.exit(), 15000)", directory
      ], { stdio: "inherit" });
      fs.writeFileSync(${JSON.stringify(record)}, String(helper.pid));
      helper.unref();
      clearInterval(lifetime);
    };`;
  try {
    await run(directory, script);
    const pid = Number(await readFile(record, "utf8"));
    expect(pid).toBeGreaterThan(1);
    expect(processExists(pid)).toBe(false);
  } finally {
    const pids = await Promise.all([record, path.join(directory, "command")].map(async file => Number(await readFile(file, "utf8").catch(() => ""))));
    await rm(directory, { recursive: true, force: true });
    for (const pid of pids) if (pid > 1) await vi.waitFor(() => expect(processExists(pid)).toBe(false));
  }
}

describe.skipIf(process.platform === "win32")("real command groups", () => {
  it.each(["exit", "cancel", "timeout"])("drains streaming output and ends a helper on %s", async reason => {
    await withFixture(async (directory, script) => {
      const controller = new AbortController();
      const program = script + (reason === "exit"
        ? 'start(); process.exitCode = 7; console.log("done");'
        : 'process.once("SIGTERM", start); fs.writeFileSync(directory + "/ready", "yes"); console.log("ready");');
      const pending = runCommand({ command: process.execPath, args: ["-e", program], env: {},
        timeoutMs: reason === "timeout" ? 1000 : 5000, signal: controller.signal });
      try {
        if (reason === "cancel") {
          await vi.waitFor(async () => expect(await readFile(path.join(directory, "ready"), "utf8")).toBe("yes"), { timeout: 3000 });
          controller.abort();
        }
        const result = await pending;
        expect(result).toMatchObject({ timedOut: reason === "timeout", stdout: reason === "exit" ? "done" : "ready",
          exit: { code: reason === "exit" ? 7 : 0, signal: null, error: null } });
      } finally {
        controller.abort();
        await pending.catch(() => undefined);
      }
    });
  });

  const keepRunning = 'start(); console.log("ready"); setInterval(() => { if (!fs.existsSync(directory)) process.exit(); }, 25);';

  it("ends the bounded group when its parent exits without requesting a stop", async () => {
    await withFixture(async (cwd, script) => {
      const helpers = createRequire(import.meta.url).resolve("@devroll/dev/processes");
      const parent = `
        import { spawn } from "node:child_process";
        import { once } from "node:events";
        import { processGroupLeaderArgs, startedProcessBirthSignature } from ${JSON.stringify(helpers)};
        const leader = spawn(process.execPath, processGroupLeaderArgs, { detached: true, env: {}, stdio: ["ignore", "pipe", "ignore", "ipc"] });
        const birthSignature = await startedProcessBirthSignature(leader.pid);
        if (!birthSignature) process.exit(1);
        leader.send({ mode: "bounded", command: process.execPath, args: ["-e", ${JSON.stringify(script + keepRunning)}], env: {}, birthSignature });
        await once(leader.stdout, "data");
        process.stdout.write(JSON.stringify({ pid: leader.pid, birthSignature }), () => process.exit(0));`;
      const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", parent], { cwd, timeout: 5000 });
      const owner = JSON.parse(stdout);
      try {
        await vi.waitFor(async () => expect(await processGroupStatus(owner.pid, owner.birthSignature)).toBe("exited"), { timeout: 2000 });
      } finally { await stopProcessGroup(owner, "test leader", 100); }
    });
  });

  it("reports unconfirmed cleanup but disconnect makes the leader end the command and helper", async () => {
    await withFixture(async (cwd, script) => {
      const controller = new AbortController();
      await expect(runProcessGroup(process.execPath, ["-e", script + keepRunning], {
        cwd, env: {}, timeoutMs: 5000, maxOutputBytes: 1024, signal: controller.signal,
        onOutput() {
          vi.mocked(processIdentityStatus).mockResolvedValueOnce("unverified");
          controller.abort();
        },
      })).rejects.toBeInstanceOf(ProcessCleanupError);
      for (const file of ["command", "pid"]) {
        const pid = Number(await readFile(path.join(cwd, file), "utf8"));
        await vi.waitFor(() => expect(processExists(pid)).toBe(false), { timeout: 2000 });
      }
    });
  });
});
