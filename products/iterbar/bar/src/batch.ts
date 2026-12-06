import type { Feedback } from "@iterbar/core";

/** Most comments in one batch; the protocol numbers them 0 to 999. */
export const MAX_BATCH = 1000;

/** What the bar knows of a batch not yet fully sent. */
export interface BatchState {
  /** The place the next draft new to the batch takes. */
  next: number;
  /** How many comments the batch holds once it is all sent: its size as last posted. */
  size: number;
  /**
   * The batch's comments the daemon said it stored, by place: the evidence that a store holds this batch. A batch
   * continues only in a store that still has at least one of them.
   */
  readonly stored: Map<number, string>;
}

/** The part of a tray draft that belongs to its batch. */
export interface BatchDraft {
  readonly text: string;
  /** The batch a Send all first tried it in, and its place there; kept while it is not sent, so a retry stays put. */
  batchId: string | null;
  batchIndex: number | null;
  /** A send may have stored it in its current batch even though it failed. */
  mayBeStored: boolean;
  /** A new batch left a possible copy in an earlier one, which the user should check for before retrying. */
  mayBeStoredInEarlierBatch: boolean;
}

/** How a Send all sends its drafts. */
export interface BatchPlan<D extends BatchDraft> {
  readonly id: string;
  readonly batch: BatchState;
  /** Drafts whose earlier send the store shows it took (its answer was lost), with the stored item: not sent again. */
  readonly stored: readonly { readonly draft: D; readonly feedback: Feedback }[];
  /** The drafts to post, in tray order, each with its place in the batch. */
  readonly send: readonly D[];
}

/** A batch's continuity could not be checked: the daemon could not list it. Nothing was sent. */
export class BatchCheckError extends Error {}

function freshBatch(): BatchState {
  return { next: 0, size: 0, stored: new Map() };
}

/** Moves `drafts` out of their batch: a new batch numbers them afresh, and a possible earlier copy is remembered. */
function leaveBatch(drafts: readonly BatchDraft[]): void {
  for (const draft of drafts) {
    draft.batchId = null;
    draft.batchIndex = null;
    draft.mayBeStoredInEarlierBatch ||= draft.mayBeStored;
    draft.mayBeStored = false;
  }
}

/**
 * Decides which batch a Send all of `drafts` (the tray, in order) goes in. A batch is continued only where the store
 * proves it: the daemon's current records must still include a comment of the batch it said it stored. Neither the
 * daemon's address, its token nor its project folder counts, so a restarted daemon over the same store continues the
 * batch, and a cleared, emptied or different store starts a new one even at the same address.
 *
 * Before deciding, the batch is checked against `lookup` (the store's records of the batch now) when anything of it
 * may be stored: stored comments that are gone stop counting as evidence, any record of the batch the store holds
 * counts, and a draft whose earlier send the store holds (its answer was lost) is reconciled as sent rather than sent
 * twice. A draft sent again after an edit keeps its
 * place, as before. A batch nothing of which can be in a store keeps its id and places without asking.
 *
 * Mutates `batches` and the drafts' batch fields; rejects with {@link BatchCheckError}, changing nothing, when the
 * lookup fails.
 */
export async function planBatch<D extends BatchDraft>(
  batches: Map<string, BatchState>,
  drafts: readonly D[],
  lookup: (batchId: string) => Promise<readonly Feedback[]>,
  newId: () => string,
): Promise<BatchPlan<D>> {
  let id = drafts.find((draft) => draft.batchId !== null)?.batchId ?? null;
  let batch = (id === null ? undefined : batches.get(id)) ?? freshBatch();
  const members = drafts.filter((draft) => id !== null && draft.batchId === id);
  const stored: { draft: D; feedback: Feedback }[] = [];
  if (id !== null && (batch.stored.size > 0 || members.some((draft) => draft.mayBeStored))) {
    let records: readonly Feedback[];
    try {
      records = (await lookup(id)).filter((record) => record.batchId === id);
    } catch (error) {
      throw new BatchCheckError((error as Error).message, { cause: error });
    }
    const present = new Set(records.map((record) => record.id));
    const known = new Set(batch.stored.values());
    for (const [index, feedbackId] of [...batch.stored]) if (!present.has(feedbackId)) batch.stored.delete(index);
    // A send whose answer was lost: the newest record at its place, unless that is a comment the bar knows of, is it.
    for (const draft of members) {
      if (!draft.mayBeStored || draft.batchIndex === null) continue;
      const record = [...records].reverse().find((each) => each.batchIndex === draft.batchIndex && !known.has(each.id));
      if (!record || record.kind !== "comment" || record.text !== draft.text) continue;
      batch.stored.set(draft.batchIndex, record.id);
      known.add(record.id);
      stored.push({ draft, feedback: record });
    }
    // Any other comment of the batch in the store (one sent again after an edit, or withdrawn after a lost answer)
    // shows the store holds the batch too.
    for (const record of records) {
      if (known.has(record.id) || record.batchIndex === undefined || batch.stored.has(record.batchIndex)) continue;
      batch.stored.set(record.batchIndex, record.id);
      known.add(record.id);
    }
    // The store holds nothing of the batch (it was cleared, or is another one, or an unanswered send never got there):
    // the rest goes in a new batch.
    if (batch.stored.size === 0) {
      batches.delete(id);
      leaveBatch(members);
      id = null;
      batch = freshBatch();
    }
  }
  const sentAlready = new Set<BatchDraft>(stored.map((each) => each.draft));
  const send = drafts.filter((draft) => !sentAlready.has(draft));
  id ??= newId();
  // The protocol numbers a batch's comments below 1,000; one that would pass that starts afresh.
  if (batch.next + send.filter((draft) => draft.batchId !== id || draft.batchIndex === null).length > MAX_BATCH) {
    batches.delete(id);
    leaveBatch(send);
    id = newId();
    batch = freshBatch();
  }
  // Drafts new to the batch take places after every one it has given out (stored, failed and kept, or withdrawn),
  // and count toward its size, which a withdrawn draft no longer does.
  for (const draft of send) {
    if (draft.batchId === id && draft.batchIndex !== null) continue;
    draft.batchId = id;
    draft.batchIndex = batch.next++;
    batch.size += 1;
  }
  batches.set(id, batch);
  return { id, batch, stored, send };
}

/** The stored comment a continuation of `batch` names (`batchContinues`): its latest, or `null` for a first send. */
export function batchAnchor(batch: BatchState): string | null {
  return [...batch.stored.values()].at(-1) ?? null;
}

/** After the daemon refused to continue batch `id` (its store changed): the drafts left go in a new batch. */
export function abandonBatch(batches: Map<string, BatchState>, id: string, drafts: readonly BatchDraft[]): void {
  batches.delete(id);
  leaveBatch(drafts.filter((draft) => draft.batchId === id));
}
