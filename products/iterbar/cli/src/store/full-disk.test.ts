import * as fs from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openFeedbackStore, type FeedbackStore } from "./store.js";
import { commentDraft, EVIDENCE, temporaryProject } from "./test-support/helpers.js";

// A full disk (or exhausted quota or inodes): nothing new can be allocated, while removing files still works.
const disk = vi.hoisted(() => ({ full: false, code: "ENOSPC", failFlushOf: null as RegExp | null, removed: [] as string[], failTemporaryRemoval: false, failRecordRemoval: false }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  const refuse = (): never => {
    throw Object.assign(new Error(`${disk.code}: no space left on device`), { code: disk.code });
  };
  return {
    ...actual,
    rm: (async (...args: Parameters<typeof actual.rm>) => {
      disk.removed.push(String(args[0]));
      if (disk.failTemporaryRemoval && String(args[0]).endsWith(".tmp")) {
        throw Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" });
      }
      if (disk.failRecordRemoval && String(args[0]).endsWith("feedback.json")) {
        disk.failRecordRemoval = false;
        throw Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" });
      }
      return actual.rm(...args);
    }) as typeof actual.rm,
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
  disk.removed = [];
  disk.failTemporaryRemoval = false;
  disk.failRecordRemoval = false;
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

it("takes back a record whose folder could not be flushed, so it never points at removed attachments", async () => {
  store = await openFeedbackStore(root);
  // The new item's folder is flushed right after its record is linked into it.
  disk.failFlushOf = /[/\\]feedback[/\\][^/\\]+$/;
  disk.removed = [];
  await expect(store.create(commentDraft, { evidence: EVIDENCE })).rejects.toMatchObject({ code: "EIO" });
  expect(disk.failFlushOf).toBeNull();
  // The record is removed before its attachment.
  const removals = disk.removed.filter((path) => !path.includes(".tmp"));
  expect(removals.map((path) => path.endsWith("feedback.json"))).toEqual([true, false]);
  expect(await store.list()).toEqual([]);
  expect(await fs.readdir(join(root, ".iterbar", "feedback"))).toEqual([]);
});

it("keeps a new item whose temporary copies could not be removed once linked in place", async () => {
  store = await openFeedbackStore(root);
  disk.failTemporaryRemoval = true;
  const created = await store.create(commentDraft, { evidence: EVIDENCE });
  disk.failTemporaryRemoval = false;
  const [item] = await store.list();
  expect(item?.id).toBe(created.id);
  expect((await store.readAttachment(created.id, created.evidence?.attachment.id as string)).data).toEqual(EVIDENCE);
});

it("keeps a failed item's attachments while its record cannot be removed", async () => {
  store = await openFeedbackStore(root);
  disk.failFlushOf = /[/\\]feedback[/\\][^/\\]+$/;
  disk.failRecordRemoval = true;
  disk.removed = [];
  await expect(store.create(commentDraft, { evidence: EVIDENCE })).rejects.toMatchObject({ code: "EIO" });
  // Only the record's removal was tried; the attachment it points at is still there.
  const removals = disk.removed.filter((path) => !path.includes(".tmp"));
  expect(removals.map((path) => path.endsWith("feedback.json"))).toEqual([true]);
  const [item] = await store.list();
  expect(item).toBeDefined();
  expect((await store.readAttachment(item!.id, item!.evidence?.attachment.id as string)).data).toEqual(EVIDENCE);
});
