import { tmpdir } from "node:os";

import { processExists } from "@devroll/dev/processes";
import { describe, expect, it } from "vitest";

import { runProcessGroup } from "../src/bounded-process.js";

// A real child writes the bytes of one multi-byte character in separate writes with a pause between them, so the
// parent receives them in separate pipe chunks. Per-chunk decoding would turn each half into U+FFFD.
const splitWriter = (fd: 1 | 2) => [
  "const bytes = Buffer.from('a\\u2014\\u{1F600}b', 'utf8');",
  "const parts = [bytes.subarray(0, 2), bytes.subarray(2, 3), bytes.subarray(3, 5), bytes.subarray(5)];",
  "const fs = require('node:fs');",
  `(async () => { for (const part of parts) { fs.writeSync(${fd}, part); await new Promise(r => setTimeout(r, 60)); } })();`,
].join("\n");

const options = { cwd: tmpdir(), env: { PATH: process.env.PATH }, timeoutMs: 10_000, maxOutputBytes: 1024 };

describe("runProcessGroup", () => {
  it("keeps multi-byte UTF-8 characters intact when they are split across stdout chunks", async () => {
    const result = await runProcessGroup(process.execPath, ["-e", splitWriter(1)], options);
    expect(result).toMatchObject({ code: 0, timedOut: false, canceled: false });
    expect(result.stdout).toBe("a—\u{1F600}b");
    expect(result.stdout).not.toContain("�");
  }, 15_000);

  it("keeps multi-byte UTF-8 characters intact when they are split across stderr chunks", async () => {
    const result = await runProcessGroup(process.execPath, ["-e", splitWriter(2)], options);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("a—\u{1F600}b");
  }, 15_000);

  it("still enforces the byte-based output cap", async () => {
    const result = await runProcessGroup(process.execPath, ["-e", "process.stdout.write('\\u2014'.repeat(400)); setTimeout(() => {}, 5000);"], { ...options, maxOutputBytes: 600 });
    expect(result.timedOut).toBe(true);
    expect(result.stdout).not.toContain("�");
  }, 15_000);

  it("reports the byte length of every stdout and stderr chunk to onOutput", async () => {
    const seen: number[] = [];
    const result = await runProcessGroup(process.execPath, ["-e", splitWriter(1)], { ...options, onOutput: bytes => seen.push(bytes) });
    expect(result.code).toBe(0);
    expect(seen.reduce((sum, bytes) => sum + bytes, 0)).toBe(Buffer.byteLength("a\u2014\u{1F600}b"));
  }, 15_000);

  it("counts the raw bytes it kept before decoding, so a replaced character does not grow them", async () => {
    const result = await runProcessGroup(process.execPath, ["-e", "process.stdout.write(Buffer.from([0x61, 0xe2, 0x80, 0xff])); process.stderr.write('e');"], options);
    expect(result).toMatchObject({ code: 0, stdout: "a\uFFFD\uFFFD", stdoutBytes: 4, stderrBytes: 1 });
  }, 15_000);

  it("neither reports nor counts the chunk that crossed its cap", async () => {
    const seen: number[] = [];
    const child = "const fs = require('node:fs'); fs.writeSync(1, 'a'.repeat(100)); setTimeout(() => { fs.writeSync(1, 'b'.repeat(100)); setInterval(() => {}, 1000); }, 200);";
    const result = await runProcessGroup(process.execPath, ["-e", child], { ...options, maxOutputBytes: 150, onOutput: bytes => seen.push(bytes) });
    expect(result).toMatchObject({ timedOut: true, stdout: "a".repeat(100), stdoutBytes: 100, stderrBytes: 0 });
    expect(seen).toEqual([100]);
  }, 15_000);
});

describe("bounded command lifecycle", () => {
  it("rejects a failed spawn but does not launch a pre-aborted request", async () => {
    const missing = "test-missing-command-448";
    await expect(runProcessGroup(missing, [], options)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(runProcessGroup(missing, [], { ...options, signal: AbortSignal.abort() })).resolves.toEqual({
      code: null, signal: null, stdout: "", stderr: "", timedOut: false, canceled: true,
    });
  });

  it.each([
    { timeoutMs: 0 }, { timeoutMs: NaN }, { timeoutMs: 2 ** 31 }, { timeoutMs: Infinity },
    { maxOutputBytes: NaN }, { maxOutputBytes: Infinity }, { maxOutputBytes: -1 }, { maxOutputBytes: 1.5 },
    { cwd: "" }, { cwd: undefined }, { env: undefined }, { env: null }, { env: [] },
  ])("validates %j before spawn", async invalid => {
    await expect(runProcessGroup("test-missing-command-448", [], { ...options, ...invalid } as typeof options)).rejects.toThrow(TypeError);
  });

  it("passes stdin and only the explicit environment, with literal argv", async () => {
    const env = Object.assign(Object.create({ NOT_ALLOWED: "test-private" }), { ALLOWED: "test-value" });
    const program = "process.stdout.write(JSON.stringify([require('node:fs').readFileSync(0, 'utf8'), process.argv[1], process.env.ALLOWED, process.env.NOT_ALLOWED]))";
    const result = await runProcessGroup(process.execPath, ["-e", program, "$ALLOWED"], { ...options, env, stdin: "one\ntwo" });
    expect(JSON.parse(result.stdout)).toEqual(["one\ntwo", "$ALLOWED", "test-value", null]);
  });

  it("shares a byte limit across streams and drops the whole crossing chunk", async () => {
    const seen: number[] = [];
    const program = "process.stdout.write('abc'); setTimeout(() => process.stderr.write('de'), 250)";
    const result = await runProcessGroup(process.execPath, ["-e", program], { ...options, maxOutputBytes: 4, onOutput: bytes => seen.push(bytes) });
    expect(result).toMatchObject({ timedOut: true, stdout: "abc", stderr: "", stdoutBytes: 3, stderrBytes: 0 });
    expect(seen).toEqual([3]);
  });

  it("cancels from the live output callback and drains what was kept", async () => {
    const controller = new AbortController();
    const result = await runProcessGroup(process.execPath, ["-e", "process.stdout.write('a'); setTimeout(() => {}, 8000)"], {
      ...options, signal: controller.signal, onOutput: () => controller.abort(),
    });
    expect(result).toMatchObject({ timedOut: false, canceled: true, stdout: "a", stdoutBytes: 1 });
  });

  it("reports deadline expiry separately from cancellation", async () => {
    const result = await runProcessGroup(process.execPath, ["-e", "setTimeout(() => {}, 8000)"], { ...options, timeoutMs: 300 });
    expect(result).toMatchObject({ timedOut: true, canceled: false });
  });

  it.skipIf(process.platform === "win32")("allows a TERM handler to finish within the interruption grace", async () => {
    const controller = new AbortController();
    const program = "process.on('SIGTERM', () => setTimeout(() => process.exit(7), 100)); process.stdout.write('a'); setTimeout(() => {}, 8000)";
    const result = await runProcessGroup(process.execPath, ["-e", program], { ...options, signal: controller.signal, onOutput: () => controller.abort() });
    expect(result).toMatchObject({ code: 7, signal: null, canceled: true });
  });

  it.skipIf(process.platform === "win32")("escalates an interrupted command that ignores TERM", async () => {
    const controller = new AbortController();
    const program = "process.on('SIGTERM', () => {}); process.stdout.write('a'); setTimeout(() => {}, 8000)";
    const result = await runProcessGroup(process.execPath, ["-e", program], { ...options, signal: controller.signal, onOutput: () => controller.abort() });
    expect(result).toMatchObject({ code: null, signal: "SIGKILL", canceled: true, timedOut: false });
  });

  it.skipIf(process.platform === "win32")("ends descendants holding both pipes immediately on command exit", async () => {
    const program = [
      "const child = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => process.stdout.write(String.fromCharCode(88)), 3000)'], { stdio: 'inherit' });",
      "child.unref(); process.stdout.write(String(child.pid)); process.exitCode = 7;",
    ].join("\n");
    const result = await runProcessGroup(process.execPath, ["-e", program], { ...options, timeoutMs: 2500 });
    expect(result).toMatchObject({ code: 7, signal: null, timedOut: false, canceled: false });
    const pid = Number(result.stdout);
    expect(pid).toBeGreaterThan(1);
    expect(processExists(pid)).toBe(false);
  });
});
