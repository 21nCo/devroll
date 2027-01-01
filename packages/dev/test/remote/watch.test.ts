import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { watchRemoteSource } from "../../src/remote/watch.js";

it("reopens a failed watcher, passing only events from the active watcher", async () => {
  vi.useFakeTimers();
  const makeWatcher = () => Object.assign(new EventEmitter(), { close: vi.fn() });
  const first = makeWatcher();
  const replacement = makeWatcher();
  const open = vi.fn<NonNullable<Parameters<typeof watchRemoteSource>[2]>>();
  open.mockReturnValueOnce(first).mockImplementationOnce(() => { throw new Error("test watch limit"); })
    .mockReturnValueOnce(replacement);
  const notify = vi.fn();
  const stop = watchRemoteSource("test-checkout", (file) => file.endsWith(".ts"), open)(notify);

  try {
    first.emit("error", new Error("test watcher failure"));
    expect(first.close).toHaveBeenCalledOnce();
    expect(notify.mock.calls).toEqual([["unhealthy"]]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(notify.mock.calls).toEqual([["unhealthy"], ["healthy"]]);

    open.mock.calls[0]![1]("change", "src/old.ts");
    const change = open.mock.calls[2]![1];
    change("change", "ignored.log");
    change("change", "src/new.ts");
    expect(notify.mock.calls).toEqual([["unhealthy"], ["healthy"], ["change"]]);
  } finally {
    stop();
    vi.useRealTimers();
  }
  expect(replacement.close).toHaveBeenCalledOnce();
});
