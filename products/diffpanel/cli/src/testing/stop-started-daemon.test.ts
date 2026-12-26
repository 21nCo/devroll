import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as serveModule from "../serve/index.js";
import { stopStartedDaemon } from "./stop-started-daemon.js";

const { startReviewDaemon, stopReviewDaemon } = serveModule;
vi.mock("../serve/index.js", async (original) => {
  const actual = await original<typeof serveModule>();
  return { ...actual, stopReviewDaemon: vi.fn(actual.stopReviewDaemon) };
});

let folder: string;

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "diffpanel-stop-started-"));
  vi.mocked(stopReviewDaemon).mockClear();
});

afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

it("stops a daemon that starts only after the first stop found nothing", async () => {
  let started = false;
  const serving = (async () => {
    await vi.waitFor(() => expect(stopReviewDaemon).toHaveBeenCalled());
    await vi.mocked(stopReviewDaemon).mock.results[0]!.value;
    const daemon = await startReviewDaemon({ home: folder, port: 0, assets: join(folder, "web") });
    started = true;
    await daemon.closed;
  })();

  await stopStartedDaemon(folder, serving);

  await serving;
  expect(started).toBe(true);
  expect(await vi.mocked(stopReviewDaemon).mock.results[0]!.value).toBe(false);
  expect(existsSync(join(folder, "daemon.lock"))).toBe(false);
  expect(existsSync(join(folder, "daemon.json"))).toBe(false);
}, 15_000);

it("gives up after its limit and names the folder", async () => {
  const stop = stopStartedDaemon(folder, new Promise(() => undefined), 200);
  await expect(stop).rejects.toThrow(`The daemon in ${folder} did not stop within 200 ms.`);
  expect(vi.mocked(stopReviewDaemon).mock.calls.length).toBeGreaterThan(1);
});

it("gives up while a stop is still pending", async () => {
  vi.mocked(stopReviewDaemon).mockReturnValueOnce(new Promise(() => undefined));
  await expect(stopStartedDaemon(folder, new Promise(() => undefined), 100)).rejects.toThrow(folder);
});

it("reports why the last stop failed", async () => {
  const refusal = new Error("refused to stop (test)");
  vi.mocked(stopReviewDaemon).mockRejectedValueOnce(refusal);
  await expect(stopStartedDaemon(folder, new Promise(() => undefined), 200)).rejects.toMatchObject({
    message: `The daemon in ${folder} did not stop within 200 ms: refused to stop (test)`, cause: refusal,
  });
});

it("returns when the start itself failed", async () => {
  const serving = sleep(100).then(() => { throw new Error("start failed (test)"); });
  await expect(stopStartedDaemon(folder, serving)).resolves.toBeUndefined();
  await expect(serving).rejects.toThrow("start failed (test)");
});
