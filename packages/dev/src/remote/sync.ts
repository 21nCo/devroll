import { randomUUID } from "node:crypto";
import {
  describeWorkspaceFile, manifestDigest, prepareWorkspaceApply, RunFnError,
  type WorkspaceApplyOptions, type WorkspaceEntry, type WorkspaceStatus,
} from "@runfn/core";
import { DevFnError } from "../core/types.js";
import {
  assertRemoteSourceUpload, assertRemoteTransferLimit, compareRemoteSource, SourceEdited,
  type RemoteSource, type RemoteSourceDelta, type RemoteSourceManifest,
} from "./source.js";

export interface RemoteSourcePending {
  operationId: string;
  bootId: string;
  baseDigest: string;
  digest: string;
  updates: readonly { path: string; executable: boolean; bytesBase64: string }[];
  deletes: readonly string[];
  validated?: true;
}

export interface RemoteSourceSyncState {
  acknowledged: {
    generation: number;
    digest: string;
    entries: readonly WorkspaceEntry[];
    bootId?: string;
    /** Changed paths awaiting the runtime's verified callback. */
    unverifiedPaths?: readonly string[];
    /** Former source directories RunFn may have left empty after deletes. */
    formerDirectories?: readonly string[];
  };
  pending?: RemoteSourcePending;
}

export interface RemoteSourceAcknowledgement {
  generation: number;
  digest: string;
  bootId: string;
  changedPaths: readonly string[];
}

export type RemoteSourceWatchEvent = "change" | "overflow" | "wake" | "unhealthy" | "healthy";
export type RemoteSourceWatch = (notify: (event: RemoteSourceWatchEvent) => void) => () => void;
export type RemoteSourceSchedule = (callback: () => void, delayMs: number) => () => void;

export interface RemoteSourceSyncOptions {
  /** Bound to the verified machine in this runtime's receipt. */
  workspace: {
    apply(input: WorkspaceApplyOptions): Promise<WorkspaceStatus>;
    status(): Promise<WorkspaceStatus>;
  };
  readSource(signal: AbortSignal): Promise<RemoteSource>;
  loadState(): Promise<RemoteSourceSyncState | undefined>;
  /** Atomically persist the state and any receipt work implied by a new acknowledgement. */
  saveState(state: RemoteSourceSyncState, acknowledgement?: RemoteSourceAcknowledgement): Promise<void>;
  /** Validate the current destination manifest before staging or publishing it. */
  validateApply?(entries: readonly WorkspaceEntry[]): void | Promise<void>;
  excludedReplayPaths?(paths: readonly string[], signal: AbortSignal): Promise<readonly string[]>;
  clearReplacedDirectories?(paths: readonly string[], signal: AbortSignal): Promise<void>;
  /** Runs after durable staging and before the host can change any live file. */
  onApplying?(event: { digest: string; changedPaths: readonly string[]; recovering: boolean }): void | Promise<void>;
  /** Runs in the same serial queue after the final verified scan, including unchanged scans. */
  onVerified?(acknowledgement: RemoteSourceAcknowledgement, signal: AbortSignal): void | Promise<void>;
  onError?(error: unknown): void;
  onInvalidated?(event: "change" | "overflow" | "wake" | "unhealthy"): void;
  watch?: RemoteSourceWatch;
  schedule?: RemoteSourceSchedule;
}

export interface RemoteSourceSync {
  sync(): Promise<RemoteSourceAcknowledgement>;
  start(): void;
  notify(event: RemoteSourceWatchEvent): void;
  close(): Promise<void>;
}

const IDENTITY = /^[A-Za-z0-9._:-]{1,128}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const RESCAN_MS = 5_000;
const DEBOUNCE_MS = 50;
const sortPaths = (paths: Iterable<string>) =>
  [...new Set(paths)].sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));

function refused(reason: string): Error {
  return new Error(`Remote source sync ${reason}.`);
}

function checkedStatus(status: WorkspaceStatus): WorkspaceStatus {
  if (!status || typeof status.digest !== "string" || !DIGEST.test(status.digest) ||
      typeof status.bootId !== "string" || !IDENTITY.test(status.bootId) ||
      (status.pendingOperationId !== undefined &&
        (typeof status.pendingOperationId !== "string" || !IDENTITY.test(status.pendingOperationId)))) {
    throw refused("received an invalid workspace status");
  }
  return status;
}

function sourceManifest(state: RemoteSourceSyncState): RemoteSourceManifest {
  const { generation, digest, entries, unverifiedPaths, formerDirectories } = state.acknowledged;
  if (!Number.isSafeInteger(generation) || generation < 0 || manifestDigest(entries) !== digest) {
    throw refused("has an invalid acknowledged manifest");
  }
  for (const paths of [unverifiedPaths, formerDirectories]) {
    if (paths === undefined) continue;
    if (!Array.isArray(paths)) throw refused("has invalid acknowledged source paths");
    for (const path of paths) assertRemoteSourceUpload({ path, executable: false, bytes: new Uint8Array() });
  }
  const files = new Map<string, WorkspaceEntry>();
  for (const entry of entries) {
    assertRemoteSourceUpload({ path: entry.path, executable: entry.executable, bytes: new Uint8Array() });
    files.set(entry.path, entry);
  }
  return { files, digest };
}

function staged(
  pending: RemoteSourcePending, previous: RemoteSourceManifest, signal: AbortSignal,
): { request: WorkspaceApplyOptions; entries: WorkspaceEntry[]; changedPaths: string[] } {
  if (pending.baseDigest !== previous.digest || pending.digest === previous.digest ||
      typeof pending.operationId !== "string" || !IDENTITY.test(pending.operationId) ||
      typeof pending.bootId !== "string" || !IDENTITY.test(pending.bootId)) {
    throw refused("has an invalid pending operation");
  }
  const request = prepareWorkspaceApply({
    operationId: pending.operationId, baseDigest: pending.baseDigest, digest: pending.digest, signal,
    updates: pending.updates.map(({ path, executable, bytesBase64 }) => {
      if (typeof bytesBase64 !== "string") throw refused("has an invalid staged payload");
      const bytes = Buffer.from(bytesBase64, "base64");
      if (bytes.toString("base64") !== bytesBase64) throw refused("has an invalid staged payload");
      return { path, executable, bytes };
    }),
    deletes: pending.deletes,
  });
  const intended = new Map(previous.files);
  for (const path of request.deletes) {
    if (!intended.delete(path)) throw refused("would delete a path outside the acknowledged manifest");
  }
  for (const file of request.updates) {
    assertRemoteSourceUpload(file);
    intended.set(file.path, describeWorkspaceFile(file));
  }
  const entries = [...intended.values()];
  if (manifestDigest(entries) !== request.digest) throw refused("has a staged payload that disagrees with its digest");
  return {
    request, entries,
    changedPaths: sortPaths([...request.updates.map(({ path }) => path), ...request.deletes]),
  };
}

function assertDeltaLimit(delta: Pick<RemoteSourceDelta, "updates" | "deletes">) {
  assertRemoteTransferLimit(delta.updates.length + delta.deletes.length,
    delta.updates.reduce((bytes, file) => bytes + BigInt(file.bytes.byteLength), 0n));
}

function stageDelta(
  delta: RemoteSourceDelta, baseDigest: string, digest: string, bootId: string, signal: AbortSignal,
): RemoteSourcePending {
  assertDeltaLimit(delta);
  const operationId = randomUUID();
  const { updates, deletes } = prepareWorkspaceApply({
    operationId, baseDigest, digest, signal, updates: delta.updates, deletes: delta.deletes,
  });
  return {
    operationId, baseDigest, digest, bootId, deletes,
    updates: updates.map(({ path, executable, bytes }) => ({
      path, executable, bytesBase64: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64"),
    })),
  };
}

function parents(path: string): string[] {
  const result: string[] = [];
  for (let slash = path.lastIndexOf("/"); slash !== -1; slash = path.lastIndexOf("/", slash - 1)) {
    result.push(path.slice(0, slash));
  }
  return result;
}

function hasShapeChange({ updates, deletes }: RemoteSourceDelta): boolean {
  const added = new Set(updates.map(({ path }) => path));
  const removed = new Set(deletes);
  return [...added].some((path) => parents(path).some((parent) => removed.has(parent))) ||
    deletes.some((path) => parents(path).some((parent) => added.has(parent)));
}

const timer: RemoteSourceSchedule = (callback, ms) => {
  const handle = setTimeout(callback, ms);
  return () => clearTimeout(handle);
};

export function createRemoteSourceSync(options: RemoteSourceSyncOptions): RemoteSourceSync {
  const schedule = options.schedule ?? timer;
  const controller = new AbortController();
  const { signal } = controller;
  let tail: Promise<unknown> = Promise.resolve();
  let started = false;
  let watcherHealthy = true;
  let invalidations = 0;
  let edits = 0;
  let stopWatch: (() => void) | undefined;
  let cancelPeriodic: (() => void) | undefined;
  let cancelScan: (() => void) | undefined;
  let verifying: AbortController | undefined;
  let backgroundPending = false;
  let needsScan = false;

  async function replay(
    state: RemoteSourceSyncState, previous: RemoteSourceManifest, pending: RemoteSourcePending,
    before: WorkspaceStatus | undefined, recovering: boolean,
  ): Promise<RemoteSourceSyncState> {
    const generation = state.acknowledged.generation + 1;
    if (!Number.isSafeInteger(generation)) throw refused("has exhausted its source generations");
    const { request, entries, changedPaths } = staged(pending, previous, signal);
    const alreadyCommitted = before?.digest === pending.digest && before.pendingOperationId === undefined;
    const atBase = before?.digest === pending.baseDigest &&
      (before.pendingOperationId === undefined || before.pendingOperationId === pending.operationId);
    if (before && !atBase && !(recovering && alreadyCommitted)) throw refused("disagrees with the workspace journal");

    const excluded = recovering && await options.excludedReplayPaths?.(request.updates.map(({ path }) => path), signal);
    if (excluded && excluded.length && !alreadyCommitted) {
      if (before?.pendingOperationId !== undefined) {
        throw new DevFnError("DEVFN_REMOTE_UNAVAILABLE", "The remote source has a partial transfer with excluded files. Run devroll down before retrying.");
      }
      const unchanged = { acknowledged: state.acknowledged };
      await options.saveState(unchanged);
      return unchanged;
    }
    if (recovering && pending.validated !== true) await options.validateApply?.(entries);
    signal.throwIfAborted();
    await options.saveState({ acknowledged: state.acknowledged, pending });
    await options.onApplying?.({ digest: pending.digest, changedPaths: [...changedPaths], recovering });
    signal.throwIfAborted();
    if (!watcherHealthy) throw refused("watcher is unhealthy");
    if (!alreadyCommitted && options.clearReplacedDirectories) {
      const files = new Set(request.updates.map(({ path }) => path));
      const former = new Set([
        ...(state.acknowledged.formerDirectories ?? []),
        ...(state.acknowledged.unverifiedPaths ?? []).filter((path) => !previous.files.has(path)).flatMap(parents),
      ]);
      const directories = new Set([...former].filter((path) => files.has(path) || parents(path).some((parent) => files.has(parent))));
      if (directories.size) {
        const live = checkedStatus(await options.workspace.status());
        if (live.digest !== pending.baseDigest || live.pendingOperationId && live.pendingOperationId !== pending.operationId) {
          throw refused("cannot confirm the base of a source directory replacement");
        }
        if (live.pendingOperationId === undefined) {
          await options.clearReplacedDirectories(sortPaths(directories).reverse(), signal);
        }
      }
    }
    const applied = alreadyCommitted && excluded && excluded.length ? before : checkedStatus(await options.workspace.apply(request).catch(async (error: unknown) => {
      if (error instanceof RunFnError && !error.mayHaveRun &&
          (error.code === "INVALID_INPUT" || error.code === "PATH_OUTSIDE" || error.code === "TRANSFER_FAILED")) {
        // A definite refusal can still leave a staged operation on the host. Keep our batch
        // unless the verified host journal proves that no part of it needs replay.
        const live = await options.workspace.status().then(checkedStatus).catch(() => undefined);
        if (live?.digest === pending.baseDigest && live.pendingOperationId === undefined) {
          await options.saveState({ acknowledged: state.acknowledged });
        }
      }
      throw error;
    }));
    // The workspace apply checks its base and reports the boot that committed a new operation.
    // A replay may return a historical receipt, so recheck the live workspace in that case.
    if (applied.digest !== pending.digest || applied.pendingOperationId !== undefined ||
      (before && applied.bootId !== before.bootId && !(alreadyCommitted && applied.bootId === pending.bootId))) {
      throw refused("received a contradictory workspace acknowledgement");
    }
    const live = before ? checkedStatus(await options.workspace.status()) : applied;
    if ((before && live.bootId !== before.bootId) || live.digest !== pending.digest || live.pendingOperationId !== undefined) {
      throw refused("could not confirm the applied workspace");
    }
    signal.throwIfAborted();
    const acknowledgement = { generation, digest: pending.digest, bootId: live.bootId, changedPaths };
    const former = new Set([...(state.acknowledged.formerDirectories ?? []), ...request.deletes.flatMap(parents)]);
    const liveFiles = new Set(entries.map(({ path }) => path));
    for (const file of liveFiles) for (const parent of parents(file)) former.delete(parent);
    const formerDirectories = sortPaths([...former].filter((path) => !liveFiles.has(path) && !parents(path).some((parent) => liveFiles.has(parent))));
    const next = {
      acknowledged: {
        generation, digest: pending.digest, entries, bootId: live.bootId,
        ...(formerDirectories.length && { formerDirectories }),
        unverifiedPaths: sortPaths([...(state.acknowledged.unverifiedPaths ?? []), ...changedPaths]),
      },
    };
    await options.saveState(next, acknowledgement);
    return next;
  }

  async function reconcile(): Promise<RemoteSourceAcknowledgement> {
    signal.throwIfAborted();
    if (!watcherHealthy) throw refused("watcher is unhealthy");
    const observedInvalidations = invalidations;
    const observedEdits = edits;
    function checkCurrent() {
      signal.throwIfAborted();
      if (!watcherHealthy || observedInvalidations !== invalidations) throw refused("was invalidated during verification");
      if (observedEdits !== edits) throw new SourceEdited("changed during verification");
    }
    let state: RemoteSourceSyncState = await options.loadState() ??
      { acknowledged: { generation: 0, digest: manifestDigest([]), entries: [] } };
    const loaded = state;
    let previous = sourceManifest(state);
    if (state.pending) {
      const before = checkedStatus(await options.workspace.status());
      state = await replay(state, previous, state.pending, before, true);
      previous = sourceManifest(state);
    }

    const next = await options.readSource(signal).catch((error: unknown) => {
      checkCurrent();
      if (error instanceof SourceEdited) notify("change");
      throw error;
    });
    let delta = compareRemoteSource(previous, next);
    const changing = delta.changedPaths.length > 0;
    const before = changing && state.acknowledged.bootId ? undefined : checkedStatus(await options.workspace.status());
    if (before && (before.digest !== previous.digest || before.pendingOperationId !== undefined)) {
      throw refused("disagrees with the acknowledged workspace");
    }
    checkCurrent();

    await options.validateApply?.([...next.files.values()]);
    checkCurrent();
    let bootId = before?.bootId ?? state.acknowledged.bootId!;
    if (changing) {
      async function apply(delta: RemoteSourceDelta, digest: string, observed?: WorkspaceStatus) {
        const pending = stageDelta(delta, previous.digest, digest, bootId, signal);
        if (options.validateApply) pending.validated = true;
        state = await replay(state, previous, pending, observed, false);
        previous = sourceManifest(state);
        bootId = state.acknowledged.bootId!;
      }
      if (hasShapeChange(delta)) {
        assertDeltaLimit({ updates: delta.updates, deletes: [] });
        const deletes = new Set(delta.deletes);
        const digest = manifestDigest([...previous.files.values()].filter(({ path }) => !deletes.has(path)));
        await apply({ updates: [], deletes: delta.deletes, changedPaths: delta.deletes }, digest, before);
        checkCurrent();
        delta = compareRemoteSource(previous, next);
        await apply(delta, next.digest);
      } else {
        await apply(delta, next.digest, before);
      }
    } else if (next.digest !== previous.digest) {
      throw refused("has a source digest that disagrees with its file set");
    }

    checkCurrent();
    if (state === loaded && state.acknowledged.unverifiedPaths !== undefined) await options.saveState(state);
    const verified = { generation: state.acknowledged.generation, digest: next.digest, bootId,
      changedPaths: [...(state.acknowledged.unverifiedPaths ?? [])] };
    if (options.onVerified) {
      const verification = new AbortController();
      verifying = verification;
      try {
        await options.onVerified(verified, AbortSignal.any([signal, verification.signal]));
        verification.signal.throwIfAborted();
        signal.throwIfAborted();
      } finally {
        verifying = undefined;
      }
    }
    if (state.acknowledged.unverifiedPaths !== undefined) {
      await options.saveState({ acknowledged: { ...state.acknowledged, unverifiedPaths: undefined } });
    }
    checkCurrent();
    return verified;
  }

  function sync(): Promise<RemoteSourceAcknowledgement> {
    const result = tail.then(reconcile).catch((error: unknown) => {
      if (!signal.aborted && !(error instanceof SourceEdited)) options.onError?.(error);
      throw error;
    });
    tail = result.catch(() => undefined);
    return result;
  }

  function queueScan(delay: number): void {
    if (!started || signal.aborted) return;
    needsScan = true;
    if (cancelScan || backgroundPending) return;
    cancelScan = schedule(() => {
      cancelScan = undefined;
      needsScan = false;
      backgroundPending = true;
      void sync().catch(() => undefined).finally(() => {
        backgroundPending = false;
        if (needsScan) queueScan(0);
      });
    }, delay);
  }

  function periodic(): void {
    cancelPeriodic = schedule(() => {
      if (signal.aborted) return;
      queueScan(0);
      periodic();
    }, RESCAN_MS);
  }

  function notify(event: RemoteSourceWatchEvent): void {
    if (signal.aborted) return;
    if (event === "unhealthy") watcherHealthy = false;
    if (event === "healthy") watcherHealthy = true;
    if (event === "change") {
      edits += 1;
      verifying?.abort(new SourceEdited("changed during verification"));
      options.onInvalidated?.(event);
    } else if (event === "overflow" || event === "wake" || event === "unhealthy") {
      invalidations += 1;
      verifying?.abort();
      options.onInvalidated?.(event);
      cancelScan?.();
      cancelScan = undefined;
    }
    queueScan(event === "change" ? DEBOUNCE_MS : 0);
  }

  return {
    sync, notify,
    start() {
      signal.throwIfAborted();
      if (started) return;
      stopWatch = options.watch?.(notify);
      started = true;
      periodic();
      queueScan(0);
    },
    async close() {
      if (!signal.aborted) {
        controller.abort();
        cancelScan?.();
        cancelPeriodic?.();
        stopWatch?.();
      }
      await tail;
    },
  };
}
