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
   * The batch's comments known to be in the store, by id, with their place: the ones the daemon said it stored and the
   * ones a lookup found. The evidence that a store holds this batch; a batch continues only in a store that still has
   * at least one of them.
   */
  readonly stored: Map<string, number | null>;
  /** A draft that may have been stored was withdrawn: the next Send all checks the store before going on. */
  uncertain: boolean;
  /**
   * The places of withdrawn drafts that may have been stored, still counted in {@link size}. Each lookup decides anew
   * how many of them the store it asked does not hold ({@link absent}): those are left out of the size the batch posts.
   */
  readonly withdrawn: Set<number>;
  absent: number;
}

/** The size a batch's comments carry: {@link BatchState.size} less the withdrawn drafts its store does not hold. */
export function postedSize(batch: BatchState): number {
  return batch.size - batch.absent;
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
  /** Whether it goes with evidence; `false` once the user removed it, so a copy filed with evidence is not this draft. */
  readonly evidence?: boolean;
}

/** How a Send all sends its drafts. */
export interface BatchPlan<D extends BatchDraft> {
  readonly id: string;
  readonly batch: BatchState;
  /** Drafts whose earlier send the store shows it took (its answer was lost), with the stored item: not sent again. */
  readonly stored: readonly { readonly draft: D; readonly feedback: Feedback }[];
  /** The drafts to post, in tray order, each with its place in the batch. */
  readonly send: readonly D[];
  /** The {@link stored} drafts are in an earlier batch than {@link send} (the batch was full). */
  readonly split: boolean;
  /** The batch's records the store lookup returned; empty when there was no lookup. */
  readonly records: readonly Feedback[];
}

/** A batch's continuity could not be checked: the daemon could not list it. Nothing was sent. */
export class BatchCheckError extends Error {}

function freshBatch(): BatchState {
  return { next: 0, size: 0, stored: new Map(), uncertain: false, withdrawn: new Set(), absent: 0 };
}

/**
 * The record among `records` (the store's records of `draft`'s batch) that is `draft`'s earlier send, or `null`: the
 * newest at its place with its text. A tray draft's place is never another draft's, so any record there is an attempt
 * of this draft; one with other text (or with evidence the draft no longer has) was sent before an edit, and the edited
 * draft is sent again at that place.
 */
export function storedCopy(draft: BatchDraft, records: readonly Feedback[]): Feedback | null {
  if (draft.batchIndex === null) return null;
  const record = [...records].reverse().find((each) => each.batchId === draft.batchId && each.batchIndex === draft.batchIndex);
  if (!record || record.kind !== "comment" || record.text !== draft.text) return null;
  // Its evidence was removed since: the copy filed with it is sent again without.
  return draft.evidence === false && (record.evidence ?? null) !== null ? null : record;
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
 * twice. A draft sent again after an edit keeps its place, as before. A batch nothing of which can be in a store keeps its id and places without asking.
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
  let records: readonly Feedback[] = [];
  if (id !== null && (batch.stored.size > 0 || batch.uncertain || members.some((draft) => draft.mayBeStored))) {
    try {
      records = (await lookup(id)).filter((record) => record.batchId === id);
    } catch (error) {
      throw new BatchCheckError((error as Error).message, { cause: error });
    }
    // Exactly the batch's records in the store now are the evidence: gone ones stop counting, and any other (sent
    // again after an edit, withdrawn after a lost answer, or with no place) counts too.
    const acknowledged = [...batch.stored.keys()];
    batch.stored.clear();
    for (const feedbackId of acknowledged) {
      const record = records.find((each) => each.id === feedbackId);
      if (record) batch.stored.set(record.id, record.batchIndex ?? null);
    }
    for (const record of records) if (!batch.stored.has(record.id)) batch.stored.set(record.id, record.batchIndex ?? null);
    batch.uncertain = false;
    // A withdrawn draft this store does not hold will not arrive in it: the batch's comments here leave it out.
    batch.absent = [...batch.withdrawn].filter((index) => !records.some((record) => record.batchIndex === index)).length;
    // A send whose answer was lost, and which the store holds: sent.
    for (const draft of members) {
      const record = draft.mayBeStored ? storedCopy(draft, records) : null;
      if (record) stored.push({ draft, feedback: record });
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
  return { id, batch, stored, send, split: stored.length > 0 && stored[0]!.draft.batchId !== id, records };
}

/** The stored comment a continuation of `batch` names (`batchContinues`): its latest, or `null` for a first send. */
export function batchAnchor(batch: BatchState): string | null {
  return [...batch.stored.keys()].at(-1) ?? null;
}
