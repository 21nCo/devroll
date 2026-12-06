import * as fs from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openFeedbackStore, type FeedbackStore } from "./store.js";
import { commentDraft, EVIDENCE, temporaryProject } from "./test-support/helpers.js";

// A full disk (or exhausted quota or inodes): nothing new can be allocated, while removing files still works.
const disk = vi.hoisted(() => ({ full: false, code: "ENOSPC", failFlushOf: null as RegExp | null, failRemovalOf: null as RegExp | null, failRenameOf: null as RegExp | null }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  const refuse = (): never => {
    throw Object.assign(new Error(`${disk.code}: no space left on device`), { code: disk.code });
  };
  return {
    ...actual,
    rm: (async (...args: Parameters<typeof actual.rm>) => {
      if (disk.failRemovalOf !== null && disk.failRemovalOf.test(String(args[0]))) {
        disk.failRemovalOf = null;
        throw Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" });
      }
      return actual.rm(...args);
    }) as typeof actual.rm,
    rename: (async (...args: Parameters<typeof actual.rename>) => {
      // Every try fails until the test clears it, Windows retries included.
      if (disk.failRenameOf !== null && disk.failRenameOf.test(String(args[0]))) {
        throw Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" });
      }
      return actual.rename(...args);
    }) as typeof actual.rename,
    open: (async (path: string, flags?: string | number, mode?: number) => {
      // Flushing this folder fails, as a directory sync that returns EIO.
      if (disk.failFlushOf !== null && flags === "r" && disk.failFlushOf.test(String(path))) {
        disk.failFlushOf = null;
        throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
      }
      if (disk.full && typeof flags === "string" && /[wa+]/.test(flags)) refuse();
      return actual.open(path, flags, mode);
    }) as typeof actual.open,
    mkdir: (async (...args: Parameters<typeof actual.mkdir>) => {
      if (disk.full) refuse();
      return actual.mkdir(...args);
    }) as typeof actual.mkdir,
    writeFile: (async (...args: Parameters<typeof actual.writeFile>) => {
      if (disk.full) refuse();
      return actual.writeFile(...args);
    }) as typeof actual.writeFile,
    link: (async (...args: Parameters<typeof actual.link>) => {
      if (disk.full) refuse();
      return actual.link(...args);
    }) as typeof actual.link,
  };
});

let root: string;
let cleanup: () => Promise<void>;
let store: FeedbackStore | undefined;

beforeEach(async () => {
  ({ root, cleanup } = await temporaryProject());
});

afterEach(async () => {
  disk.full = false;
  disk.failFlushOf = null;
  disk.failRemovalOf = null;
  disk.failRenameOf = null;
  await store?.close();
  store = undefined;
  await cleanup();
});

for (const code of ["ENOSPC", "EDQUOT"]) {
  it(`Delete all reclaims every item when nothing can be allocated (${code}), and the batch does not continue`, async () => {
    store = await openFeedbackStore(root);
    const draft = { ...commentDraft, evidenceWindow: null, batchId: "batch-1", batchSize: 2, batchIndex: 0 };
    const first = await store.create(draft);
    await store.create({ ...commentDraft, evidenceWindow: null });
    disk.code = code;
    disk.full = true;
    const result = await store.deleteAll();
    expect(result.failed).toEqual([]);
    expect(result.leftover).toEqual([]);
    expect(result.deleted).toHaveLength(2);
    expect(await store.list()).toEqual([]);
    // The batch's comment is gone, so it is not continued, and the refusal allocates nothing either.
    await expect(store.create({ ...draft, batchIndex: 1, batchContinues: first.id })).rejects.toMatchObject({ code: "batch_changed" });
  });
}

const STAGING = /[/\\]feedback[/\\]\.new-[^/\\]+$/;

it("shows nothing of a new item that could not be put together, and the next open sweeps its private folder", async () => {
  store = await openFeedbackStore(root);
  // Flushing the private folder the item is put together in fails, and so does removing it.
  disk.failFlushOf = STAGING;
  disk.failRemovalOf = STAGING;
  await expect(store.create(commentDraft, { evidence: EVIDENCE })).rejects.toMatchObject({ code: "EIO" });
  expect(disk.failFlushOf).toBeNull();
  expect(disk.failRemovalOf).toBeNull();
  expect(await store.list()).toEqual([]);
  const left = await fs.readdir(join(root, ".iterbar", "feedback"));
  expect(left).toEqual([expect.stringMatching(/^\.new-/)]);
  await store.close();
  store = await openFeedbackStore(root);
  expect(await fs.readdir(join(root, ".iterbar", "feedback"))).toEqual([]);
  expect(await store.list()).toEqual([]);
});

it("leaves a new item whole when the feedback folder cannot be flushed after it is in place, and fails the write", async () => {
  store = await openFeedbackStore(root);
  disk.failFlushOf = /[/\\]feedback$/;
  await expect(store.create(commentDraft, { evidence: EVIDENCE })).rejects.toMatchObject({ code: "EIO" });
  expect(disk.failFlushOf).toBeNull();
  // The caller checks the store: the item is there, with the attachment its record names.
  const [item] = await store.list();
  expect(item).toBeDefined();
  expect((await store.readAttachment(item!.id, item!.evidence?.attachment.id as string)).data).toEqual(EVIDENCE);
});

it("files a resent attempt once even when the first write failed to flush after the item was in place", async () => {
  store = await openFeedbackStore(root);
  const draft = { ...commentDraft, evidenceWindow: null, attemptId: "attempt-1" };
  disk.failFlushOf = /[/\\]feedback$/;
  await expect(store.create(draft)).rejects.toMatchObject({ code: "EIO" });
  // The resend is answered only once the item is flushed: a flush that fails again fails it too.
  disk.failFlushOf = /[/\\]feedback$/;
  await expect(store.create(draft)).rejects.toMatchObject({ code: "EIO" });
  const again = await store.create(draft);
  expect((await store.list()).map((item) => item.id)).toEqual([again.id]);
});

it("removes a new item's private folder that a failed write left, in Delete all and at the next open", async () => {
  store = await openFeedbackStore(root);
  const feedback = join(root, ".iterbar", "feedback");
  disk.failFlushOf = STAGING;
  disk.failRemovalOf = STAGING;
  await expect(store.create(commentDraft, { evidence: EVIDENCE })).rejects.toMatchObject({ code: "EIO" });
  expect(await fs.readdir(feedback)).toHaveLength(1);
  expect(await store.deleteAll()).toEqual({ deleted: [], failed: [], leftover: [] });
  expect(await fs.readdir(feedback)).toEqual([]);
  // Removed, but not flushed: reported as left over, since a crash could bring it back.
  disk.failFlushOf = STAGING;
  disk.failRemovalOf = STAGING;
  await expect(store.create(commentDraft, { evidence: EVIDENCE })).rejects.toMatchObject({ code: "EIO" });
  const [staging] = await fs.readdir(feedback);
  disk.failFlushOf = /[/\\]feedback$/;
  expect(await store.deleteAll()).toEqual({ deleted: [], failed: [], leftover: [staging] });
  // A retry finds nothing left to remove, but the removal stays pending until a flush makes it durable.
  expect(await fs.readdir(feedback)).toEqual([]);
  disk.failFlushOf = /[/\\]feedback$/;
  expect(await store.deleteAll()).toEqual({ deleted: [], failed: [], leftover: [staging] });
  expect(await store.deleteAll()).toEqual({ deleted: [], failed: [], leftover: [] });

  // One that can't be removed at the next open is left there, and the store opens all the same.
  disk.failFlushOf = STAGING;
  disk.failRemovalOf = STAGING;
  await expect(store.create(commentDraft, { evidence: EVIDENCE })).rejects.toMatchObject({ code: "EIO" });
  await store.close();
  disk.failRemovalOf = STAGING;
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    store = await openFeedbackStore(root);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("left by an interrupted write"));
  } finally {
    warn.mockRestore();
  }
  expect(await store.list()).toEqual([]);
  expect(await fs.readdir(feedback)).toHaveLength(1);
});

/**
 * Opens the store so that the batch's first comment is removed in place right before the continuation is published,
 * then `breakTakeBack` runs; writes that comment and sends the continuation, which fails without a refusal.
 */
async function continueRemovedBatch(breakTakeBack: () => void, announce?: (feedback: { id: string }) => void) {
  let remove: string | null = null;
  store = await openFeedbackStore(root, {
    beforePublish: async () => {
      if (remove === null) return;
      await fs.rm(join(root, ".iterbar", "feedback", remove), { recursive: true, force: true });
      breakTakeBack();
    },
  });
  const inBatch = { ...commentDraft, evidenceWindow: null, batchId: "batch-1", batchSize: 2 };
  const first = await store.create({ ...inBatch, batchIndex: 0 });
  remove = first.id;
  const continued = { ...inBatch, batchIndex: 1, batchContinues: first.id, attemptId: "attempt-1" };
  const error = await store.create(continued, {}, announce ? { announce } : {}).then(() => null, (cause: unknown) => cause);
  remove = null;
  expect(error).toBeInstanceOf(Error);
  expect(error).not.toMatchObject({ code: "batch_changed" });
  return { continued, error: error as Error };
}

it("does not refuse a continuation it could not take back out, and files its resend as that item", async () => {
  // The new item can't be moved back out. It stays visible, so it is announced although the write fails.
  const announced: string[] = [];
  const announce = (feedback: { id: string }) => void announced.push(feedback.id);
  const { continued, error } = await continueRemovedBatch(() => void (disk.failRenameOf = /[/\\]feedback[/\\][a-z0-9][^/\\]*$/), announce);
  expect(error.message).toContain("could not be taken back out");
  disk.failRenameOf = null;
  const listed = await store!.list();
  expect(listed).toHaveLength(1);
  const [left] = listed;
  expect(left).toMatchObject({ batchIndex: 1 });
  expect(announced).toEqual([left!.id]);
  // Its resends answer with it, and announce it no more.
  expect(await store!.create(continued, {}, { announce })).toEqual(left);
  expect(await store!.create(continued, {}, { announce })).toEqual(left);
  expect(announced).toEqual([left!.id]);
});

it("does not refuse a continuation whose take-back could not be flushed", async () => {
  // The next flush of the feedback folder is the take-back's.
  const { continued } = await continueRemovedBatch(() => void (disk.failFlushOf = /[/\\]feedback$/));
  expect(disk.failFlushOf).toBeNull();
  expect(await store!.list()).toEqual([]);
  // The take-back is not on disk yet, so a crash could bring the item back: a resend fails rather than file it again,
  // until a flush settles it.
  disk.failFlushOf = /[/\\]feedback$/;
  await expect(store!.create(continued)).rejects.toThrow("could not be saved yet");
  expect(await store!.list()).toEqual([]);
  // Settled: the item is gone for good, and the resend is filed (here refused, as the batch is still gone).
  await expect(store!.create(continued)).rejects.toMatchObject({ code: "batch_changed" });
  expect(await store!.list()).toEqual([]);
});

it("announces an item once it is visible, even when the write then fails to flush it", async () => {
  store = await openFeedbackStore(root);
  const announced: string[] = [];
  disk.failFlushOf = /[/\\]feedback$/;
  await expect(store.create({ ...commentDraft, evidenceWindow: null, attemptId: "attempt-1" }, {}, { announce: (feedback) => void announced.push(feedback.id) }))
    .rejects.toMatchObject({ code: "EIO" });
  const [stored] = await store.list();
  expect(announced).toEqual([stored!.id]);
  // Its resend is answered with it, and not announced again.
  expect(await store.create({ ...commentDraft, evidenceWindow: null, attemptId: "attempt-1" }, {}, { announce: (feedback) => void announced.push(feedback.id) })).toEqual(stored);
  expect(announced).toEqual([stored!.id]);
});

it("announces an item at its next answer when the announcement failed", async () => {
  store = await openFeedbackStore(root);
  const announced: string[] = [];
  let fail = true;
  const announce = (feedback: { id: string }) => {
    if (fail) throw new Error("test announcement failure");
    announced.push(feedback.id);
  };
  await expect(store.create({ ...commentDraft, evidenceWindow: null, attemptId: "attempt-1" }, {}, { announce })).rejects.toThrow("test announcement failure");
  fail = false;
  const stored = await store.create({ ...commentDraft, evidenceWindow: null, attemptId: "attempt-1" }, {}, { announce });
  expect(announced).toEqual([stored.id]);
  expect(await store.list()).toEqual([stored]);
});

it("announces an item first answered without an announcement at its next answer that has one", async () => {
  store = await openFeedbackStore(root);
  const draft = { ...commentDraft, evidenceWindow: null, attemptId: "attempt-1" };
  const stored = await store.create(draft);
  const announced: string[] = [];
  const announce = (feedback: { id: string }) => void announced.push(feedback.id);
  expect(await store.create(draft, {}, { announce })).toEqual(stored);
  expect(await store.create(draft, {}, { announce })).toEqual(stored);
  expect(announced).toEqual([stored.id]);
});
