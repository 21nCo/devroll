import { spawn } from "node:child_process";
import { once } from "node:events";
import { describe, expect, it } from "vitest";
import { hasProcessEnded, isEndedStat, waitForProcessExit } from "./process-exit.js";

describe("isEndedStat", () => {
  it.each([
    ["a sleeping process", "101 (example) S 1 101 101 0 -1", false],
    ["an ended process that nobody has collected", "102 (example) Z 1 102 102 0 -1", true],
    ["a sleeping process with brackets and a Z in its name", "103 (a) Z (b) S 1 103 103 0 -1", false],
  ])("reads the state of %s", (_name, stat, ended) => {
    expect(isEndedStat(stat)).toBe(ended);
  });
});

describe("waitForProcessExit", () => {
  it("fails while a process is alive and succeeds once it is stopped", async () => {
    const child = spawn(process.execPath, ["--eval", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    try {
      await once(child, "spawn");
      const pid = child.pid!;
      expect(hasProcessEnded(pid)).toBe(false);
      await expect(waitForProcessExit(pid, 50)).rejects.toThrow(`Process ${pid} remained visible after 50ms.`);
      child.kill("SIGKILL");
      await waitForProcessExit(pid, 2_000);
      expect(hasProcessEnded(pid)).toBe(true);
    } finally {
      child.kill("SIGKILL");
    }
  });

  // Only Linux shows an ended process that nobody has collected through /proc.
  it.runIf(process.platform === "linux")("counts an ended process that nobody has collected as ended", async () => {
    // The shell becomes the long sleep, which never collects the short one it started.
    const parent = spawn("sh", ["-c", "sleep 0.2 & echo $!; exec sleep 30"], { stdio: ["ignore", "pipe", "ignore"] });
    try {
      const [output] = await once(parent.stdout, "data") as [Buffer];
      const pid = Number(output.toString().trim());
      expect(pid).toBeGreaterThan(0);
      await waitForProcessExit(pid, 2_000);
      expect(() => process.kill(pid, 0)).not.toThrow();
      expect(hasProcessEnded(pid)).toBe(true);
    } finally {
      parent.kill("SIGKILL");
    }
  });
});
