import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as serveModule from "../serve/index.js";
import { stopStartedDaemon } from "./stop-started-daemon.js";

const { startReviewDaemon, stopReviewDaemon } = serveModule;
vi.mock("../serve/index.js", async (original) => ({
  ...await original<typeof serveModule>(),
  stopReviewDaemon: vi.fn(),
}));
const { stopReviewDaemon: realStop } = await vi.importActual<typeof serveModule>("../serve/index.js");

let folder: string;
/** A `serve` call that only ends after the test, and with it the helper's asking. */
let unfinished: Promise<void>;
let finish: () => void;

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "diffpanel-stop-started-"));
  unfinished = new Promise((resolve) => { finish = resolve; });
  vi.mocked(stopReviewDaemon).mockReset().mockImplementation(realStop);
});

afterEach(async () => {
  finish();
  await rm(folder, { recursive: true, force: true });
});

/**
 * Starts a daemon in `folder` and resolves once it has closed. Until the start is complete, a stop finds nothing: a
 * daemon that is stopped while it opens its store reports a failed start, which is not what these tests are about.
 */
async function serveLate(): Promise<void> {
  vi.mocked(stopReviewDaemon).mockResolvedValue(false);
  const daemon = await startReviewDaemon({ home: folder, port: 0, assets: join(folder, "web") });
  vi.mocked(stopReviewDaemon).mockImplementation(realStop);
  await daemon.closed;
}

function expectNoDaemon() {
  expect(existsSync(join(folder, "daemon.lock"))).toBe(false);
  expect(existsSync(join(folder, "daemon.json"))).toBe(false);
}

it("stops a daemon that starts only after the first stop found nothing", async () => {
  const serving = (async () => {
    await vi.waitFor(() => expect(stopReviewDaemon).toHaveBeenCalled());
    expect(await vi.mocked(stopReviewDaemon).mock.results[0]!.value).toBe(false);
    await serveLate();
  })();

  await stopStartedDaemon(folder, serving);

  await serving;
  expectNoDaemon();
}, 15_000);

it("stops a daemon that starts only after the limit", async () => {
  let start!: () => void;
  const serving = new Promise<void>((resolve) => { start = resolve; }).then(serveLate);
  try {
    await expect(stopStartedDaemon(folder, serving, 100)).rejects.toThrow(folder);
  } finally {
    start();
  }
  await serving;
  expectNoDaemon();
}, 15_000);

it("gives up after its limit and names the folder", async () => {
  const stop = stopStartedDaemon(folder, unfinished, 200);
  await expect(stop).rejects.toThrow(`The daemon in ${folder} did not stop within 200 ms.`);
  expect(vi.mocked(stopReviewDaemon).mock.calls.length).toBeGreaterThan(1);
});

it("gives up while a stop is still pending", async () => {
  vi.mocked(stopReviewDaemon).mockReturnValueOnce(new Promise(() => undefined));
  await expect(stopStartedDaemon(folder, unfinished, 100)).rejects.toThrow(folder);
});

it("reports why the last stop failed", async () => {
  const refusal = new Error("refused to stop (test)");
  vi.mocked(stopReviewDaemon).mockRejectedValueOnce(refusal);
  await expect(stopStartedDaemon(folder, unfinished, 200)).rejects.toMatchObject({
    message: `The daemon in ${folder} did not stop within 200 ms: refused to stop (test)`, cause: refusal,
  });
});

it("returns when the start itself failed", async () => {
  const serving = sleep(100).then(() => { throw new Error("start failed (test)"); });
  await expect(stopStartedDaemon(folder, serving)).resolves.toBeUndefined();
  await expect(serving).rejects.toThrow("start failed (test)");
});

it("returns when the start fails while a stop is still pending", async () => {
  vi.mocked(stopReviewDaemon).mockReturnValue(new Promise(() => undefined));
  const serving = sleep(100).then(() => { throw new Error("start failed (test)"); });
  await expect(stopStartedDaemon(folder, serving)).resolves.toBeUndefined();
  await expect(serving).rejects.toThrow("start failed (test)");
  expect(stopReviewDaemon).toHaveBeenCalledTimes(1);
});
