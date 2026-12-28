import { expect, it, vi } from "vitest";
import { screenshotWorker } from "./screenshot-worker.js";

const started = vi.hoisted(() => [] as unknown[]);
vi.mock("node:worker_threads", () => ({
  Worker: class {
    constructor(_path: string, { workerData }: { workerData: unknown }) {
      started.push(workerData);
      if (started.length === 1) throw new Error("No thread left");
    }
    once(event: string, listener: (message: unknown) => void) {
      if (event === "message") queueMicrotask(() => listener("fake result"));
    }
  },
}));

it("answers null for a worker that cannot start, and still runs the next job", async () => {
  const run = screenshotWorker<{ pair: number }, string>("/fake-worker.js");
  expect(await Promise.all([run({ pair: 1 }), run({ pair: 2 })])).toEqual([null, "fake result"]);
  expect(started).toEqual([{ pair: 1 }, { pair: 2 }]);
});
