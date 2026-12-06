import type { Feedback } from "@iterbar/core";
import { describe, expect, it, vi } from "vitest";
import { batchAnchor, BatchCheckError, MAX_BATCH, planBatch, postedSize, storedCopy, type BatchDraft, type BatchState } from "./batch.js";

function draft(text: string, fields: Partial<BatchDraft> = {}): BatchDraft {
  return { text, batchId: null, batchIndex: null, mayBeStored: false, mayBeStoredInEarlierBatch: false, ...fields };
}

function record(id: string, batchId: string, batchIndex: number, text = `text ${id}`): Feedback {
  return { id, kind: "comment", text, batchId, batchIndex } as Feedback;
}

function ids(): () => string {
  let count = 0;
  return () => `batch-new-${++count}`;
}

describe("planBatch", () => {
  it("numbers a first Send all in a new batch without asking the store", async () => {
    const batches = new Map<string, BatchState>();
    const lookup = vi.fn();
    const drafts = [draft("A"), draft("B")];
    const plan = await planBatch(batches, drafts, lookup, ids());
    expect(lookup).not.toHaveBeenCalled();
    expect(plan.id).toBe("batch-new-1");
    expect(drafts.map((each) => [each.batchId, each.batchIndex])).toEqual([["batch-new-1", 0], ["batch-new-1", 1]]);
    expect(plan.batch).toMatchObject({ next: 2, size: 2 });
    expect(batchAnchor(plan.batch)).toBeNull();
  });

  it("keeps a refused batch's id and places without asking, since nothing of it can be stored", async () => {
    const batches = new Map<string, BatchState>([["batch-1", { next: 2, size: 2, stored: new Map(), uncertain: false, withdrawn: new Set(), absent: 0 }]]);
    const lookup = vi.fn();
    const drafts = [draft("A", { batchId: "batch-1", batchIndex: 0 }), draft("C")];
    const plan = await planBatch(batches, drafts, lookup, ids());
    expect(lookup).not.toHaveBeenCalled();
    expect(plan.id).toBe("batch-1");
    expect(drafts.map((each) => each.batchIndex)).toEqual([0, 2]);
    expect(plan.batch.size).toBe(3);
  });

  it("continues a batch whose stored comments the store still has, whatever daemon serves it, naming the latest", async () => {
    const batches = new Map<string, BatchState>([["batch-1", { next: 3, size: 3, stored: new Map([["fb-0", 0], ["fb-1", 1]]), uncertain: false, withdrawn: new Set(), absent: 0 }]]);
    const drafts = [draft("C", { batchId: "batch-1", batchIndex: 2 })];
    const plan = await planBatch(batches, drafts, async () => [record("fb-0", "batch-1", 0), record("fb-1", "batch-1", 1)], ids());
    expect(plan.id).toBe("batch-1");
    expect(drafts[0]).toMatchObject({ batchId: "batch-1", batchIndex: 2 });
    expect(plan.batch.size).toBe(3);
    expect(batchAnchor(plan.batch)).toBe("fb-1");
  });

  it("derives continuity from the comments that survived a partial clear", async () => {
    const batches = new Map<string, BatchState>([["batch-1", { next: 3, size: 3, stored: new Map([["fb-0", 0], ["fb-1", 1]]), uncertain: false, withdrawn: new Set(), absent: 0 }]]);
    const drafts = [draft("C", { batchId: "batch-1", batchIndex: 2 })];
    const plan = await planBatch(batches, drafts, async () => [record("fb-0", "batch-1", 0)], ids());
    expect(plan.id).toBe("batch-1");
    expect(batchAnchor(plan.batch)).toBe("fb-0");
    expect([...plan.batch.stored]).toEqual([["fb-0", 0]]);
  });

  it("starts a new batch when the store has none of the batch's comments: cleared, empty or another store", async () => {
    const batches = new Map<string, BatchState>([["batch-1", { next: 3, size: 3, stored: new Map([["fb-0", 0]]), uncertain: false, withdrawn: new Set(), absent: 0 }]]);
    const drafts = [
      draft("B", { batchId: "batch-1", batchIndex: 1, mayBeStored: true }),
      draft("C", { batchId: "batch-1", batchIndex: 2 }),
    ];
    // Another store may even hold a comment with the same id, but not of this batch.
    const plan = await planBatch(batches, drafts, async () => [record("fb-0", "batch-other", 0)], ids());
    expect(plan.id).toBe("batch-new-1");
    expect(batches.has("batch-1")).toBe(false);
    expect(drafts.map((each) => [each.batchId, each.batchIndex])).toEqual([["batch-new-1", 0], ["batch-new-1", 1]]);
    // A possible copy in the cleared batch is still something to check for.
    expect(drafts[0]).toMatchObject({ mayBeStored: false, mayBeStoredInEarlierBatch: true });
    expect(plan.batch).toMatchObject({ next: 2, size: 2 });
    expect(batchAnchor(plan.batch)).toBeNull();
  });

  it("reconciles a send whose answer was lost with the record the store holds, and does not send it again", async () => {
    const batches = new Map<string, BatchState>([["batch-1", { next: 2, size: 2, stored: new Map(), uncertain: false, withdrawn: new Set(), absent: 0 }]]);
    const drafts = [
      draft("A", { batchId: "batch-1", batchIndex: 0, mayBeStored: true }),
      draft("B", { batchId: "batch-1", batchIndex: 1, mayBeStored: true }),
    ];
    const stored = record("fb-0", "batch-1", 0, "A");
    const plan = await planBatch(batches, drafts, async () => [stored], ids());
    expect(plan.id).toBe("batch-1");
    expect(plan.stored).toEqual([{ draft: drafts[0], feedback: stored }]);
    expect(plan.send).toEqual([drafts[1]]);
    // B may still have been stored and cleared since: the warning stays.
    expect(drafts[1]).toMatchObject({ batchIndex: 1, mayBeStored: true });
    expect(batchAnchor(plan.batch)).toBe("fb-0");
  });

  it("sends an edited draft again at its place rather than taking the earlier copy for it", async () => {
    const batches = new Map<string, BatchState>([["batch-1", { next: 2, size: 2, stored: new Map([["fb-0", 0]]), uncertain: false, withdrawn: new Set(), absent: 0 }]]);
    const drafts = [draft("B, edited", { batchId: "batch-1", batchIndex: 1, mayBeStored: true })];
    const plan = await planBatch(batches, drafts, async () => [record("fb-0", "batch-1", 0), record("fb-1", "batch-1", 1, "B")], ids());
    expect(plan.stored).toEqual([]);
    expect(plan.send).toEqual(drafts);
    expect(drafts[0]).toMatchObject({ batchId: "batch-1", batchIndex: 1 });
  });

  it("starts a new batch when nothing proves where an unanswered send went", async () => {
    const batches = new Map<string, BatchState>([["batch-1", { next: 1, size: 1, stored: new Map(), uncertain: false, withdrawn: new Set(), absent: 0 }]]);
    const drafts = [draft("A", { batchId: "batch-1", batchIndex: 0, mayBeStored: true })];
    const plan = await planBatch(batches, drafts, async () => [], ids());
    expect(plan.id).toBe("batch-new-1");
    expect(drafts[0]).toMatchObject({ batchIndex: 0, mayBeStored: false, mayBeStoredInEarlierBatch: true });
  });

  it("fails without changing anything when the store cannot be asked: a failed lookup is not an empty store", async () => {
    const state: BatchState = { next: 2, size: 2, stored: new Map([["fb-0", 0]]), uncertain: false, withdrawn: new Set(), absent: 0 };
    const batches = new Map<string, BatchState>([["batch-1", state]]);
    const drafts = [draft("B", { batchId: "batch-1", batchIndex: 1, mayBeStored: true })];
    await expect(planBatch(batches, drafts, async () => {
      throw new Error("The daemon did not answer");
    }, ids())).rejects.toBeInstanceOf(BatchCheckError);
    expect(batches.get("batch-1")).toBe(state);
    expect([...state.stored]).toEqual([["fb-0", 0]]);
    expect(drafts[0]).toMatchObject({ batchId: "batch-1", batchIndex: 1, mayBeStored: true });
  });

  it("starts afresh past the protocol's 1,000 places", async () => {
    const batches = new Map<string, BatchState>([["batch-1", { next: MAX_BATCH, size: 3, stored: new Map(), uncertain: false, withdrawn: new Set(), absent: 0 }]]);
    const drafts = [draft("A", { batchId: "batch-1", batchIndex: 5 }), draft("new")];
    const plan = await planBatch(batches, drafts, vi.fn(), ids());
    expect(plan.id).toBe("batch-new-1");
    expect(drafts.map((each) => each.batchIndex)).toEqual([0, 1]);
  });
});

describe("planBatch evidence", () => {
  it("checks the store after a draft that may be stored was withdrawn, and starts afresh in an empty one", async () => {
    const batches = new Map<string, BatchState>([["batch-1", { next: 2, size: 2, stored: new Map(), uncertain: true, withdrawn: new Set(), absent: 0 }]]);
    const lookup = vi.fn(async () => []);
    const drafts = [draft("B", { batchId: "batch-1", batchIndex: 1 })];
    const plan = await planBatch(batches, drafts, lookup, ids());
    expect(lookup).toHaveBeenCalledWith("batch-1");
    expect(plan.id).toBe("batch-new-1");
    expect(plan.batch).toMatchObject({ size: 1, uncertain: false, withdrawn: new Set(), absent: 0 });
  });

  it("stops counting a withdrawn draft the store turns out not to hold, while the batch goes on", async () => {
    const batches = new Map<string, BatchState>([["batch-1", {
      next: 3, size: 3, stored: new Map([["fb-1", 1]]), uncertain: true, withdrawn: new Set([0]), absent: 0,
    }]]);
    const drafts = [draft("C", { batchId: "batch-1", batchIndex: 2 })];
    const plan = await planBatch(batches, drafts, async () => [record("fb-1", "batch-1", 1)], ids());
    expect(plan.id).toBe("batch-1");
    expect(plan.batch).toMatchObject({ size: 3, absent: 1, uncertain: false });
    expect(postedSize(plan.batch)).toBe(2);
    // Back in a store that holds it, it counts again.
    plan.batch.uncertain = true;
    await planBatch(batches, drafts, async () => [record("fb-0", "batch-1", 0), record("fb-1", "batch-1", 1)], ids());
    expect(postedSize(plan.batch)).toBe(3);
  });

  it("counts a record of the batch with no place as evidence", async () => {
    const batches = new Map<string, BatchState>([["batch-1", { next: 2, size: 2, stored: new Map([["fb-0", 0]]), uncertain: false, withdrawn: new Set(), absent: 0 }]]);
    const drafts = [draft("B", { batchId: "batch-1", batchIndex: 1 })];
    const placeless = { id: "fb-x", kind: "comment", text: "x", batchId: "batch-1" } as Feedback;
    const plan = await planBatch(batches, drafts, async () => [placeless], ids());
    expect(plan.id).toBe("batch-1");
    expect(batchAnchor(plan.batch)).toBe("fb-x");
  });

  it("still matches a draft with a record an earlier lookup found, once its text is back as it was", async () => {
    const batches = new Map<string, BatchState>([["batch-1", { next: 2, size: 2, stored: new Map([["fb-0", 0], ["fb-1", 1]]), uncertain: false, withdrawn: new Set(), absent: 0 }]]);
    const drafts = [draft("B", { batchId: "batch-1", batchIndex: 1, mayBeStored: true })];
    const original = record("fb-1", "batch-1", 1, "B");
    const plan = await planBatch(batches, drafts, async () => [record("fb-0", "batch-1", 0), original], ids());
    expect(plan.stored).toEqual([{ draft: drafts[0], feedback: original }]);
    expect(plan.send).toEqual([]);
  });
});

describe("storedCopy", () => {
  it("is the newest record at the draft's place with its text, and nothing for another text or batch", () => {
    const pending = draft("B", { batchId: "batch-1", batchIndex: 1 });
    const newest = record("fb-2", "batch-1", 1, "B");
    expect(storedCopy(pending, [record("fb-1", "batch-1", 1, "B"), newest])).toBe(newest);
    expect(storedCopy(pending, [record("fb-1", "batch-1", 1, "B, before an edit")])).toBeNull();
    expect(storedCopy(pending, [record("fb-1", "batch-2", 1, "B")])).toBeNull();
    expect(storedCopy(draft("B"), [newest])).toBeNull();
  });

  it("is nothing for a record filed with evidence the draft no longer has", () => {
    const withEvidence = { ...record("fb-1", "batch-1", 1, "B"), evidence: { window: {}, attachment: {} } } as unknown as Feedback;
    expect(storedCopy(draft("B", { batchId: "batch-1", batchIndex: 1, evidence: false }), [withEvidence])).toBeNull();
    expect(storedCopy(draft("B", { batchId: "batch-1", batchIndex: 1, evidence: true }), [withEvidence])).toBe(withEvidence);
    expect(storedCopy(draft("B", { batchId: "batch-1", batchIndex: 1, evidence: false }), [record("fb-2", "batch-1", 1, "B")])).not.toBeNull();
  });
});
