import { describe, expect, it } from "vitest";
import { JsonLinesProcess, type StoreProcessMessage } from "./helpers.js";

const LOCKED_LINE = 'JSON.stringify({ event: "error", code: "store_locked", ownerPid: 1 }) + "\\n"';

// What a losing store-process.mjs does: print its error line, then exit at once.
const PRINT_THEN_EXIT = ["-e", `process.stdout.write(${LOCKED_LINE}); process.exit(0);`];

describe("StoreProcess", () => {
  it("waits for paused stdout after observing the child exit", async () => {
    const child = new JsonLinesProcess(PRINT_THEN_EXIT);
    // Pause delivery to readline before the event loop can read the line. Start next() inside
    // the exit handler, while stdout is still paused, then let the buffered line reach readline.
    child.child.stdout.pause();
    const result = new Promise<StoreProcessMessage>((resolve) => {
      child.child.once("exit", () => {
        resolve(child.next("acquired", "error"));
        child.child.stdout.resume();
      });
    });
    await expect(result).resolves.toMatchObject({ event: "error", code: "store_locked" });
  });

  it("reads the last line a child prints right before it exits", async () => {
    // Node can report the child's exit before its stdout delivers that line, so repeat enough to hit that order.
    for (let round = 0; round < 25; round += 1) {
      const children = Array.from({ length: 8 }, () => new JsonLinesProcess(PRINT_THEN_EXIT));
      const results = await Promise.all(children.map((child) => child.next("acquired", "error")));
      expect(results.map((result) => result.code)).toEqual(children.map(() => "store_locked"));
    }
  }, 60_000);

  it("still fails when a child exits cleanly without the awaited line", async () => {
    const child = new JsonLinesProcess(["-e", `process.stdout.write(${LOCKED_LINE.replace("error", "ready")});`]);
    await expect(child.next("acquired")).rejects.toThrow("Store process exited before acquired");
  });

  it("still reports a crash when a child exits non-zero", async () => {
    const child = new JsonLinesProcess(["-e", 'process.stderr.write("boom"); process.exit(3);']);
    await expect(child.next("acquired", "error")).rejects.toThrow("Store process crashed: boom");
  });
});
