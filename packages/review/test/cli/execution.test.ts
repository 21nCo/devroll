import { mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { runProcess } from "../../src/cli/execution.js";

async function gone(pid: number) {
  try {
    process.kill(pid, 0);
    if (process.platform !== "linux") return false;
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    return /^[ZX]/.test(stat.slice(stat.lastIndexOf(")") + 2));
  } catch (error) {
    return ["ESRCH", "ENOENT"].includes((error as NodeJS.ErrnoException).code ?? "");
  }
}

describe.skipIf(process.platform === "win32")("host command groups", () => {
  it.each(["cancel", "timeout"])("ends an inherited-pipe helper on %s and keeps descriptor input and launch bytes", async reason => {
    const cwd = await mkdtemp(path.join(tmpdir(), "devroll-host-"));
    const archive = path.join(cwd, "archive");
    const record = path.join(cwd, "helper");
    const controller = new AbortController();
    const launch = "reviewfn:exec:1\n";
    const helper = `
      const fs = require("node:fs");
      fs.writeFileSync("helper", String(process.pid));
      setInterval(() => { if (!fs.existsSync("archive")) process.exit(); }, 25);
      setTimeout(() => process.exit(1), 15000);`;
    const program = `
      const fs = require("node:fs");
      if (!fs.fstatSync(0).isFile()) process.exit(2);
      fs.writeSync(2, ${JSON.stringify(launch)});
      fs.writeSync(1, fs.readFileSync(0));
      require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(helper)}], { stdio: "inherit" });`;
    let input: Awaited<ReturnType<typeof open>> | undefined;
    let pending: ReturnType<typeof runProcess> | undefined;
    try {
      await writeFile(archive, "test");
      input = await open(archive, "r");
      pending = runProcess(process.execPath, ["-e", program], cwd, reason === "timeout" ? 1000 : 5000,
        1024, controller.signal, { stdin: input.fd, stderrPrefixBytes: launch.length });
      if (reason === "cancel") {
        await vi.waitFor(async () => expect(Number(await readFile(record, "utf8"))).toBeGreaterThan(1), { timeout: 3000 });
        controller.abort();
      }
      expect(await pending).toMatchObject({ timedOut: reason === "timeout", canceled: reason === "cancel", stdout: "test",
        stderr: launch, stdoutBytes: 4, outputBytes: launch.length + 4, incompleteCapture: false });
      const pid = Number(await readFile(record, "utf8"));
      expect(pid).toBeGreaterThan(1);
      expect(await gone(pid)).toBe(true);
    } finally {
      controller.abort();
      await pending?.catch(() => undefined);
      await input?.close();
      const pid = Number(await readFile(record, "utf8").catch(() => ""));
      await rm(cwd, { recursive: true, force: true });
      if (pid > 1) await vi.waitFor(async () => expect(await gone(pid)).toBe(true));
    }
  });
});
