import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { processIdentityStatus, startedProcessBirthSignature } from "@devroll/dev/processes";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const cli = fileURLToPath(new URL("../dist/bin.js", import.meta.url));

const server = `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
const helper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
createServer((_request, response) => response.end("ready")).listen(Number(process.env.PORT), "127.0.0.1", () => {
  writeFileSync("pids.json", JSON.stringify([process.pid, helper.pid]));
  console.log("listening");
});`;

const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; throw error; }
};

describe.runIf(process.platform === "win32")("the processes of devroll dev on Windows", () => {
  let directory: string;
  let started: Array<{ pid: number; birth: string | undefined }> = [];

  const devroll = (...args: string[]) => {
    const result = spawnSync(process.execPath, [cli, "dev", ...args, "--json", "--state-dir", path.join(directory, "state")], { cwd: path.join(directory), encoding: "utf8", timeout: 60_000 });
    if (result.error) throw result.error;
    return JSON.parse(result.stdout) as { ok: boolean };
  };

  beforeEach(() => {
    directory = realpathSync.native(mkdtempSync(path.join(tmpdir(), "devroll-windows-processes-")));
    writeFileSync(path.join(directory, "server.mjs"), server);
    writeFileSync(path.join(directory, "devroll.config.json"), JSON.stringify({
      version: 1, project: { id: "windows-processes" }, ports: { app: { env: "PORT" } },
      processes: { app: { adapter: "command", command: ["node", "server.mjs"], ports: ["app"], health: { type: "http", port: "app", path: "/" } } },
      profiles: { default: { processes: ["app"] } },
    }));
  });
  afterEach(async () => {
    for (const { pid, birth } of started.splice(0)) if (birth && await processIdentityStatus(pid, birth) === "running") process.kill(pid);
    rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
  });

  it("keep running after the start and all end with the stop", async () => {
    const up = devroll("up", "--trust");
    expect(up, JSON.stringify(up)).toMatchObject({ ok: true });
    const pids = JSON.parse(readFileSync(path.join(directory, "pids.json"), "utf8")) as number[];
    started = await Promise.all(pids.map(async (pid) => ({ pid, birth: await startedProcessBirthSignature(pid) })));
    expect(started.map(({ birth }) => typeof birth)).toEqual(["string", "string"]);
    expect(pids.map(alive)).toEqual([true, true]);
    const status = devroll("status");
    expect(JSON.stringify(status)).toContain("running");
    const down = devroll("down");
    expect(down, JSON.stringify(down)).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(pids.map(alive)).toEqual([false, false]), { timeout: 5_000 });
  }, 120_000);
});
