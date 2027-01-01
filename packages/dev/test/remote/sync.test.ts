import { describeWorkspaceFile, manifestDigest, RunFnError, type WorkspaceApplyOptions, type WorkspaceStatus } from "@runfn/core";
import { describe, expect, it, vi } from "vitest";
import type { RemoteSource, RemoteSourceFile } from "../../src/remote/source.js";
import {
  createRemoteSourceSync, type RemoteSourceAcknowledgement, type RemoteSourceSchedule,
  type RemoteSourceSyncOptions, type RemoteSourceSyncState, type RemoteSourceWatchEvent,
} from "../../src/remote/sync.js";

function snapshot(files: Record<string, string>): RemoteSource {
  const entries = new Map<string, RemoteSourceFile>();
  for (const [path, text] of Object.entries(files)) {
    const file = { path, bytes: Buffer.from(text), executable: false };
    entries.set(path, { ...file, ...describeWorkspaceFile(file) });
  }
  return { files: entries, digest: manifestDigest([...entries.values()]) };
}

function latch<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function fixture() {
  let state: RemoteSourceSyncState | undefined;
  let status: WorkspaceStatus = { digest: manifestDigest([]), bootId: "test-boot" };
  let desired = snapshot({});
  const applied = new Map<string, WorkspaceStatus>();
  const options = {
    workspace: {
      status: vi.fn(async () => ({ ...status })),
      apply: vi.fn(async (input: WorkspaceApplyOptions) => {
        expect(state?.pending?.operationId).toBe(input.operationId);
        const earlier = applied.get(input.operationId);
        if (earlier) return earlier;
        expect(input.baseDigest).toBe(status.digest);
        status = { digest: input.digest, bootId: status.bootId };
        applied.set(input.operationId, status);
        return status;
      }),
    },
    readSource: vi.fn(async () => desired),
    loadState: vi.fn(async () => structuredClone(state)),
    saveState: vi.fn<RemoteSourceSyncOptions["saveState"]>(async (next) => {
      state = structuredClone(next);
    }),
    onApplying: vi.fn<NonNullable<RemoteSourceSyncOptions["onApplying"]>>(),
    onVerified: vi.fn<NonNullable<RemoteSourceSyncOptions["onVerified"]>>(),
    onError: vi.fn(),
    onInvalidated: vi.fn(),
  } satisfies RemoteSourceSyncOptions;
  return {
    options,
    setSource(files: Record<string, string>) { desired = snapshot(files); },
    setStatus(next: Partial<WorkspaceStatus>) { status = { ...status, ...next }; },
    setState(next: RemoteSourceSyncState) { state = next; },
    get state() { return state; },
  };
}

describe("remote source sync", () => {
  it("refuses an oversized delta before staging or uploading it", async () => {
    const fake = fixture();
    const sync = createRemoteSourceSync(fake.options);
    fake.setSource({ "old.txt": "remove" });
    await sync.sync();
    fake.options.saveState.mockClear();
    fake.options.workspace.apply.mockClear();
    fake.setSource(Object.fromEntries(Array.from({ length: 10_000 }, (_, index) => [`new-${index}.txt`, "add"])));
    await expect(sync.sync()).rejects.toThrow("has 10001 files, exceeding the RunFn limit of 10000 entries per transfer");
    expect(fake.options.saveState).not.toHaveBeenCalled();
    expect(fake.options.workspace.apply).not.toHaveBeenCalled();
    await sync.close();
  });

  it("leaves a file in place if the directory replacing it exceeds the transfer limit", async () => {
    const fake = fixture();
    const sync = createRemoteSourceSync(fake.options);
    fake.setSource({ config: "keep" });
    await sync.sync();
    fake.options.saveState.mockClear();
    fake.options.workspace.apply.mockClear();
    fake.setSource(Object.fromEntries(Array.from({ length: 10_001 }, (_, index) => [`config/new-${index}.txt`, "add"])));
    await expect(sync.sync()).rejects.toThrow("has 10001 files, exceeding the RunFn limit of 10000 entries per transfer");
    expect(fake.options.saveState).not.toHaveBeenCalled();
    expect(fake.options.workspace.apply).not.toHaveBeenCalled();
    await sync.close();
  });

  it("replaces a nested directory with a file after a separately verified deletion", async () => {
    const fake = fixture();
    const cleared = vi.fn(async () => {});
    const first = createRemoteSourceSync({ ...fake.options, clearReplacedDirectories: cleared });
    fake.setSource({ "config/old/nested.js": "old" });
    await first.sync();
    fake.setSource({});
    await first.sync();
    expect(fake.state?.acknowledged.unverifiedPaths).toBeUndefined();
    await first.close();

    fake.setSource({ config: "new" });
    const restarted = createRemoteSourceSync({ ...fake.options, clearReplacedDirectories: cleared });
    await restarted.sync();
    expect(cleared).toHaveBeenCalledWith(["config/old", "config"], expect.any(AbortSignal));
    expect(fake.state?.acknowledged.digest).toBe(snapshot({ config: "new" }).digest);
    await restarted.close();
  });

  it("replays a previously checked batch before validating and publishing the new manifest", async () => {
    const fake = fixture();
    const before = { "manifest.json": "old" };
    const after = { "manifest.json": "new" };
    let trusted = snapshot(before).files.get("manifest.json")!.digest;
    const validateApply = vi.fn((entries) => {
      if (entries[0].digest !== trusted) throw new Error("The manifest is untrusted");
    });
    const sync = createRemoteSourceSync({ ...fake.options, validateApply });
    fake.setSource(before);
    fake.options.workspace.apply.mockRejectedValueOnce(new Error("Connection lost"));
    await expect(sync.sync()).rejects.toThrow("Connection lost");
    fake.setSource(after);
    trusted = snapshot(after).files.get("manifest.json")!.digest;
    await expect(sync.sync()).resolves.toMatchObject({ digest: snapshot(after).digest });
    expect(validateApply.mock.calls.map(([entries]) => entries[0].digest)).toEqual([snapshot(before).files.get("manifest.json")!.digest, trusted]);
    expect(fake.options.onVerified).toHaveBeenCalledTimes(1);
    expect(fake.options.onVerified.mock.calls[0][0].digest).toBe(snapshot(after).digest);
  });

  it.each([false, true])("never retransmits a newly excluded update (host staged: %s)", async (staged) => {
    const fake = fixture();
    fake.setSource({ "notes.txt": "old draft" });
    const options = { ...fake.options, excludedReplayPaths: vi.fn(async () => ["notes.txt"]) };
    const sync = createRemoteSourceSync(options);
    fake.options.workspace.apply.mockImplementationOnce(async (input) => {
      if (staged) fake.setStatus({ pendingOperationId: input.operationId });
      throw new Error("Connection lost");
    });
    await expect(sync.sync()).rejects.toThrow("Connection lost");
    fake.setSource({});
    if (staged) {
      await expect(sync.sync()).rejects.toThrow("Run devroll down");
      expect(fake.state?.pending).toBeDefined();
      expect(fake.options.onVerified).not.toHaveBeenCalled();
    } else {
      await expect(sync.sync()).resolves.toMatchObject({ digest: manifestDigest([]) });
      expect(fake.state?.pending).toBeUndefined();
    }
    expect(fake.options.workspace.apply).toHaveBeenCalledTimes(1);
  });

  it.each([["config", "config/index.js"], ["config/index.js", "config"]])("removes %s before adding %s and verifies once", async (oldPath, newPath) => {
    const fake = fixture();
    const clearReplacedDirectories = vi.fn(async () => {
      expect(fake.state?.pending?.updates[0].path).toBe(newPath);
      expect(fake.options.workspace.apply).toHaveBeenCalledTimes(2);
    });
    const sync = createRemoteSourceSync({ ...fake.options, clearReplacedDirectories });
    fake.setSource({ [oldPath]: "before" });
    await sync.sync();
    fake.options.onVerified.mockClear();
    fake.setSource({ [newPath]: "after" });
    await sync.sync();
    const [, [removal], [addition]] = fake.options.workspace.apply.mock.calls;
    expect(removal).toMatchObject({ deletes: [oldPath], updates: [], digest: manifestDigest([]) });
    expect(addition).toMatchObject({ deletes: [], updates: [{ path: newPath }], baseDigest: removal.digest });
    if (newPath === "config") expect(clearReplacedDirectories).toHaveBeenCalledWith(["config"], expect.any(AbortSignal));
    else expect(clearReplacedDirectories).not.toHaveBeenCalled();
    expect(fake.options.onVerified).toHaveBeenCalledTimes(1);
  });

  it("leaves the directory cleanup alone when the host has already staged the replacement", async () => {
    const fake = fixture();
    const cleared = vi.fn(async () => {});
    const sync = createRemoteSourceSync({ ...fake.options, clearReplacedDirectories: cleared });
    fake.setSource({ "config/nested/file": "old" });
    await sync.sync();
    fake.setSource({ config: "new" });
    const apply = fake.options.workspace.apply.getMockImplementation()!;
    fake.options.workspace.apply.mockImplementation(async (request) => {
      if (!request.updates.length) return apply(request);
      fake.setStatus({ pendingOperationId: request.operationId });
      throw new Error("Lost during apply");
    });
    await expect(sync.sync()).rejects.toThrow("Lost during apply");
    expect(cleared).toHaveBeenCalledTimes(1);
    fake.options.workspace.apply.mockImplementation(async (request) => {
      fake.setStatus({ pendingOperationId: undefined });
      return apply(request);
    });
    await sync.sync();
    expect(cleared).toHaveBeenCalledTimes(1);
    await sync.close();
  });

  it("stages before upload and serializes a second scan while an edit transfers", async () => {
    const fake = fixture();
    const realApply = fake.options.workspace.apply.getMockImplementation()!;
    const entered = latch<void>();
    const release = latch<void>();
    fake.options.workspace.apply.mockImplementationOnce(async (input) => {
      entered.resolve();
      await release.promise;
      return realApply(input);
    });
    fake.setSource({ "index.html": "first" });
    const sync = createRemoteSourceSync(fake.options);
    const first = sync.sync();
    await entered.promise;
    expect(fake.state?.acknowledged.generation).toBe(0);
    expect(fake.options.onVerified).not.toHaveBeenCalled();
    fake.setSource({ "index.html": "second", "package.json": "{}" });
    const second = sync.sync();
    expect(fake.options.workspace.apply).toHaveBeenCalledTimes(1);
    release.resolve();
    expect(await first).toMatchObject({ generation: 1, changedPaths: ["index.html"] });
    expect(await second).toMatchObject({ generation: 2, changedPaths: ["index.html", "package.json"] });
    expect(fake.options.workspace.status).toHaveBeenCalledTimes(2);
    expect(fake.state?.pending).toBeUndefined();
    expect(fake.options.workspace.apply.mock.calls[0][0].digest)
      .toBe(fake.options.workspace.apply.mock.calls[1][0].baseDigest);
    await sync.close();
  });

  it("validates the exact manifest before staging and again before recovering a batch", async () => {
    const fake = fixture();
    const untrusted = { "devroll.config.json": '{"project":"untrusted-fixture"}' };
    const trusted = snapshot({ "devroll.config.json": '{"project":"trusted-fixture"}' });
    fake.setSource(untrusted);
    const validateApply = vi.fn<NonNullable<RemoteSourceSyncOptions["validateApply"]>>().mockImplementation((entries) => {
      if (entries[0]?.digest !== trusted.files.get("devroll.config.json")?.digest) throw new Error("Untrusted source snapshot");
    });
    const sync = createRemoteSourceSync({ ...fake.options, validateApply });
    await expect(sync.sync()).rejects.toThrow("Untrusted source snapshot");
    expect(fake.options.saveState).not.toHaveBeenCalled();
    expect(fake.options.workspace.apply).not.toHaveBeenCalled();

    const older = createRemoteSourceSync(fake.options);
    fake.options.workspace.apply.mockRejectedValueOnce(new Error("Connection lost"));
    await expect(older.sync()).rejects.toThrow("Connection lost");
    fake.setSource({ "devroll.config.json": '{"project":"trusted-fixture"}' });
    fake.options.workspace.apply.mockClear();
    await expect(sync.sync()).rejects.toThrow("Untrusted source snapshot");
    expect(fake.options.workspace.apply).not.toHaveBeenCalled();
    await older.close();
    await sync.close();
  });

  it("recovers the saved exact batch before acknowledging newer edits", async () => {
    const fake = fixture();
    fake.setSource({ "index.html": "before interruption" });
    fake.options.workspace.apply.mockImplementationOnce(async (input) => {
      fake.setStatus({ pendingOperationId: input.operationId });
      throw new RunFnError("RESULT_UNKNOWN", { mayHaveRun: true });
    });
    const original = createRemoteSourceSync(fake.options);
    await expect(original.sync()).rejects.toMatchObject({ code: "RESULT_UNKNOWN" });
    const pending = fake.state?.pending;
    expect(pending?.operationId).toBeTruthy();
    expect(fake.options.onVerified).not.toHaveBeenCalled();
    await original.close();

    fake.setSource({ "index.html": "after interruption", "lockfile": "test lock" });
    const resumed = createRemoteSourceSync(fake.options);
    const result = await resumed.sync();
    const [first, replay, newer] = fake.options.workspace.apply.mock.calls.map(([call]) => {
      const input = { ...call };
      delete input.signal;
      return input;
    });
    expect(replay).toEqual(first);
    expect(Buffer.from(replay.updates[0].bytes).toString()).toBe("before interruption");
    expect(newer.operationId).not.toBe(pending?.operationId);
    expect(newer.baseDigest).toBe(pending?.digest);
    expect(result).toMatchObject({ generation: 2, changedPaths: ["index.html", "lockfile"] });
    expect(fake.options.saveState.mock.calls.filter(([, ack]) => ack).map(([, ack]) => ack?.generation)).toEqual([1, 2]);
    await resumed.close();
  });

  it.each(["INVALID_INPUT", "PATH_OUTSIDE", "TRANSFER_FAILED"] as const)(
    "picks up newer edits after %s confirms the workspace stayed at its base", async (code) => {
      const fake = fixture();
      fake.setSource({ "index.html": "refused" });
      fake.options.workspace.apply.mockRejectedValueOnce(new RunFnError(code));
      const sync = createRemoteSourceSync(fake.options);
      await expect(sync.sync()).rejects.toMatchObject({ code });
      expect(fake.state?.pending).toBeUndefined();
      expect(fake.options.onVerified).not.toHaveBeenCalled();

      fake.setSource({ "index.html": "corrected" });
      await expect(sync.sync()).resolves.toMatchObject({ generation: 1, changedPaths: ["index.html"] });
      const [[first], [latest]] = fake.options.workspace.apply.mock.calls;
      expect(latest.operationId).not.toBe(first.operationId);
      expect(Buffer.from(latest.updates[0].bytes).toString()).toBe("corrected");
      await sync.close();
    },
  );

  it("keeps the staged batch when a refusal leaves the host journal pending", async () => {
    const fake = fixture();
    fake.setSource({ "index.html": "staged" });
    fake.options.workspace.apply.mockImplementationOnce(async (input) => {
      fake.setStatus({ pendingOperationId: input.operationId });
      throw new RunFnError("TRANSFER_FAILED");
    });
    const sync = createRemoteSourceSync(fake.options);
    await expect(sync.sync()).rejects.toMatchObject({ code: "TRANSFER_FAILED" });
    expect(fake.state?.pending?.operationId).toBe(fake.options.workspace.apply.mock.calls[0][0].operationId);
    expect(fake.options.onVerified).not.toHaveBeenCalled();
    await sync.close();
  });

  it("checks live status on a historical acknowledgement after a reboot", async () => {
    const fake = fixture();
    fake.setSource({ "index.html": "committed" });
    const realApply = fake.options.workspace.apply.getMockImplementation()!;
    fake.options.workspace.apply.mockImplementationOnce(async (input) => {
      await realApply(input);
      throw new Error("test reply lost");
    });
    const first = createRemoteSourceSync(fake.options);
    await expect(first.sync()).rejects.toThrow("test reply lost");
    await first.close();
    fake.setStatus({ bootId: "test-reboot" });
    const next = createRemoteSourceSync(fake.options);
    expect(await next.sync()).toMatchObject({ generation: 1, bootId: "test-reboot" });
    expect(fake.options.workspace.apply).toHaveBeenCalledTimes(2);
    expect(fake.state?.pending).toBeUndefined();
    await next.close();
  });

  it("fails closed for a foreign pending operation or an incompatible acknowledgement", async () => {
    const fake = fixture();
    fake.setSource({ "index.html": "desired" });
    fake.setStatus({ pendingOperationId: "test-foreign-operation" });
    const sync = createRemoteSourceSync(fake.options);
    await expect(sync.sync()).rejects.toThrow("disagrees with the acknowledged workspace");
    expect(fake.options.workspace.apply).not.toHaveBeenCalled();
    fake.setStatus({ pendingOperationId: undefined });
    fake.options.workspace.apply.mockImplementationOnce(async (input) => ({ digest: input.digest, bootId: "test-other-boot" }));
    await expect(sync.sync()).rejects.toThrow("contradictory workspace acknowledgement");
    expect(fake.state?.acknowledged.generation).toBe(0);
    expect(fake.state?.pending).toBeDefined();
    expect(fake.options.onVerified).not.toHaveBeenCalled();
    await sync.close();
  });

  it("refuses changed staged bytes and credential-like source before upload", async () => {
    const fake = fixture();
    const sync = createRemoteSourceSync(fake.options);
    fake.setSource({ "main.txt": ["ghs", "x".repeat(36)].join("_") });
    await expect(sync.sync()).rejects.toThrow("credential-like content");
    expect(fake.options.saveState).not.toHaveBeenCalled();
    expect(fake.options.workspace.apply).not.toHaveBeenCalled();

    fake.setSource({ "main.txt": "public" });
    fake.options.workspace.apply.mockRejectedValueOnce(new Error("test disconnection"));
    await expect(sync.sync()).rejects.toThrow("test disconnection");
    const state = fake.state!;
    const pending = state.pending!;
    fake.setState({
      ...state,
      pending: { ...pending, updates: [{ ...pending.updates[0], bytesBase64: Buffer.from("other").toString("base64") }] },
    });
    await expect(sync.sync()).rejects.toThrow("disagrees with its digest");
    expect(fake.options.workspace.apply).toHaveBeenCalledTimes(1);
    await sync.close();
  });

  it("retains the pending batch when the acknowledged receipt cannot be written", async () => {
    const fake = fixture();
    const save = fake.options.saveState.getMockImplementation()!;
    fake.options.saveState.mockImplementation(async (state, ack) => {
      if (ack) throw new Error("test receipt unavailable");
      await save(state);
    });
    fake.setSource({ "main.txt": "public" });
    const sync = createRemoteSourceSync(fake.options);
    await expect(sync.sync()).rejects.toThrow("test receipt unavailable");
    expect(fake.state?.pending).toBeDefined();
    expect(fake.options.onVerified).not.toHaveBeenCalled();
    fake.options.saveState.mockImplementation(save);
    expect(await sync.sync()).toMatchObject({ generation: 1, changedPaths: ["main.txt"] });
    expect(fake.options.workspace.apply.mock.calls[0][0].operationId)
      .toBe(fake.options.workspace.apply.mock.calls[1][0].operationId);
    await sync.close();
  });

  it("delivers durably acknowledged paths again when runtime reconciliation fails", async () => {
    const fake = fixture();
    fake.setSource({ "package.json": "{}" });
    fake.options.onVerified.mockRejectedValueOnce(new Error("test install interrupted"));
    const first = createRemoteSourceSync(fake.options);
    await expect(first.sync()).rejects.toThrow("test install interrupted");
    expect(fake.state?.acknowledged.unverifiedPaths).toEqual(["package.json"]);
    expect(fake.state?.pending).toBeUndefined();
    await first.close();

    const next = createRemoteSourceSync(fake.options);
    expect(await next.sync()).toMatchObject({ generation: 1, changedPaths: ["package.json"] });
    expect(await next.sync()).toMatchObject({ generation: 1, changedPaths: [] });
    expect(fake.options.workspace.apply).toHaveBeenCalledTimes(1);
    await next.close();
  });

  it("cancels runtime verification when the watcher invalidates it", async () => {
    const fake = fixture();
    const entered = latch<AbortSignal>();
    fake.options.onVerified.mockImplementationOnce(async (_ack, signal) => {
      entered.resolve(signal);
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    });
    const sync = createRemoteSourceSync(fake.options);
    const verification = sync.sync();
    const active = await entered.promise;
    sync.notify("overflow");
    expect(active.aborted).toBe(true);
    await expect(verification).rejects.toThrow();
    await sync.close();
  });

  it("handles watcher debounce, periodic rescans, wake, and disposal", async () => {
    const fake = fixture();
    let notify!: (event: RemoteSourceWatchEvent) => void;
    const stop = vi.fn();
    const timers = new Set<{ callback: () => void; delayMs: number }>();
    const schedule: RemoteSourceSchedule = (callback, delayMs) => {
      const task = { callback, delayMs };
      timers.add(task);
      return () => { timers.delete(task); };
    };
    function fire(delayMs: number) {
      const task = [...timers].find((item) => item.delayMs === delayMs)!;
      expect(task).toBeDefined();
      timers.delete(task);
      task.callback();
    }
    let verified = latch<RemoteSourceAcknowledgement>();
    fake.options.onVerified.mockImplementation((ack) => verified.resolve(ack));
    const sync = createRemoteSourceSync({
      ...fake.options, schedule, watch: (callback) => { notify = callback; return stop; },
    });
    const waitForBackground = async (delayMs: number) => {
      verified = latch<RemoteSourceAcknowledgement>();
      fire(delayMs);
      const ack = await verified.promise;
      // Drain the serialized work and its scheduler continuation.
      await sync.sync();
      return ack;
    };

    sync.start();
    expect(await waitForBackground(0)).toMatchObject({ generation: 0 });
    fake.setSource({ "main.txt": "one" });
    notify("change");
    notify("change");
    expect([...timers].filter((task) => task.delayMs === 50)).toHaveLength(1);
    expect(await waitForBackground(50)).toMatchObject({ generation: 1 });
    fake.setSource({ "main.txt": "two" });
    fire(5_000);
    expect(await waitForBackground(0)).toMatchObject({ generation: 2 });
    notify("wake");
    expect(fake.options.onInvalidated).toHaveBeenCalledWith("wake");
    expect(await waitForBackground(0)).toMatchObject({ generation: 2, changedPaths: [] });
    notify("unhealthy");
    await expect(sync.sync()).rejects.toThrow("watcher is unhealthy");
    fake.setSource({ "main.txt": "edited while unobserved" });
    notify("healthy");
    expect(await waitForBackground(0)).toMatchObject({ generation: 3, changedPaths: ["main.txt"] });

    await sync.close();
    expect(stop).toHaveBeenCalledOnce();
    expect(timers.size).toBe(0);
  });
});
