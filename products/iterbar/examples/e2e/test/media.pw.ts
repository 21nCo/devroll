import { execFile } from "node:child_process";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";

const run = promisify(execFile);
const script = fileURLToPath(new URL("../media/capture.mjs", import.meta.url));

test("captures the real composer, completed thread and video from a disposable app", async ({ browserName }, testInfo) => {
  expect(browserName).toBe("chromium");
  const tmp = testInfo.outputPath("tmp");
  const output = testInfo.outputPath("media");
  await mkdir(tmp, { recursive: true });
  await run(process.execPath, [script, output], {
    env: { ...process.env, TMPDIR: tmp },
    timeout: 90_000,
  });

  expect(await readdir(tmp)).toEqual([]);
  expect((await readdir(output)).sort()).toEqual(["comment-to-done.jpg", "comment-to-done.webm", "composer.jpg"]);
  for (const name of ["composer.jpg", "comment-to-done.jpg"]) {
    const image = await readFile(join(output, name));
    expect(image.subarray(0, 3).toString("hex")).toBe("ffd8ff");
  }
  const video = await readFile(join(output, "comment-to-done.webm"));
  expect(video.subarray(0, 4).toString("hex")).toBe("1a45dfa3");
});

test("cleans up when Chromium cannot launch", async ({ browserName }, testInfo) => {
  expect(browserName).toBe("chromium");
  const tmp = testInfo.outputPath("tmp");
  const output = testInfo.outputPath("media");
  await mkdir(tmp, { recursive: true });
  await expect(run(process.execPath, [script, output], {
    env: { ...process.env, TMPDIR: tmp, PLAYWRIGHT_BROWSERS_PATH: join(tmp, "missing") },
    timeout: 45_000,
  })).rejects.toThrow(/Executable doesn't exist/);
  expect(await readdir(tmp)).toEqual([]);
  expect((await readdir(testInfo.outputDir)).sort()).toEqual(["tmp"]);
});
