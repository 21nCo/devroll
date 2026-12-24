import { feedbackDraftSchema, idSchema, safeParseMessage, SCHEMA_VERSION, type ActiveVariant, type FeedbackTarget } from "@iterbar/core";

/** Local storage key, per origin, holding the draft tray; a bar given a project adds the project (see {@link draftsStorageKey}). */
export const DRAFTS_STORAGE_KEY = "iterbar:drafts";

/** Local storage key, per origin, holding the comment each tab's composer has open; with a project, it is added as for drafts. */
export const COMPOSER_STORAGE_KEY = "iterbar:composer";

/** Most open comments stored for an origin: those of closed tabs stay until they expire. */
const MAX_STORED_COMPOSERS = 100;

/** Stored drafts older than this are dropped when they are read. */
export const MAX_DRAFT_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** Largest stored tray, in UTF-16 code units: a longer value is ignored, and never written. */
export const MAX_STORED_DRAFTS_LENGTH = 4_000_000;

/** The longest page address the protocol takes. */
const MAX_PAGE_URL_LENGTH = 8192;

/** Why a restored draft goes without a screenshot: it was taken at the pick, in a page that is gone. */
export const RESTORED_SCREENSHOT_REASON = "restored after a page reload";

/** The storage key for a project's drafts: one per project on an origin, like the toolbar state's. */
export function draftsStorageKey(project: string | null): string {
  return project ? `${DRAFTS_STORAGE_KEY}:${project}` : DRAFTS_STORAGE_KEY;
}

/** What is stored of a draft. Its screenshot, evidence events and dev-state snapshot belong to the page it was made in. */
export interface StoredDraft {
  readonly id: string;
  readonly text: string;
  readonly attemptId: string;
  /** Whether it goes with evidence. */
  readonly evidence: boolean;
  readonly target: FeedbackTarget | null;
  readonly pageUrl: string;
  readonly activeVariants: readonly ActiveVariant[];
  /** A composer's comment that was being sent, with no answer yet. */
  readonly sending?: true;
}

interface Entry {
  readonly draft: StoredDraft;
  /** When it was first stored, in ms since the epoch. */
  readonly createdAt: number;
}

/** The origin of `address`, or `address` itself when it is not one. */
function originOf(address: string): string {
  try {
    return new URL(address).origin;
  } catch {
    return address;
  }
}

/**
 * Reads one stored entry, or `null` for one that is malformed, too old, or that the daemon would refuse. A page address
 * that is only too long is let through: the daemon refuses that draft at Send all, but its text is the user's to keep.
 */
function parseEntry(value: unknown, now: number): Entry | null {
  if (typeof value !== "object" || value === null) return null;
  const { id, text, attemptId, evidence, target, pageUrl, activeVariants, sending, createdAt } = value as Record<string, unknown>;
  if (!idSchema.safeParse(id).success || typeof attemptId !== "string" || typeof evidence !== "boolean") return null;
  if (typeof createdAt !== "number" || !Number.isFinite(createdAt) || now - createdAt > MAX_DRAFT_AGE_MS) return null;
  if (typeof pageUrl !== "string") return null;
  // Checked as the comment it will be sent as, so the protocol's own limits apply.
  const comment = safeParseMessage(feedbackDraftSchema, {
    schemaVersion: SCHEMA_VERSION, kind: "comment", text, attemptId, target, activeVariants,
    pageUrl: pageUrl.length > MAX_PAGE_URL_LENGTH ? originOf(pageUrl) : pageUrl,
    screenshotUnavailableReason: RESTORED_SCREENSHOT_REASON, evidenceWindow: null,
  }, "stored draft");
  if (!comment.success) return null;
  const { data } = comment;
  return {
    draft: {
      id: id as string, text: data.text, attemptId, evidence, target: data.target, pageUrl, activeVariants: data.activeVariants,
      ...(sending === true ? { sending } : {}),
    },
    createdAt,
  };
}

/** The entries stored under `key`; `null` when nothing is, or nothing readable. */
function readEntries(key: string): Entry[] | null {
  let stored: unknown;
  try {
    const text = localStorage.getItem(key);
    if (text === null) return null;
    stored = text.length > MAX_STORED_DRAFTS_LENGTH ? null : JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(stored)) return null;
  const now = Date.now();
  const entries = new Map<string, Entry>();
  for (const value of stored) {
    const entry = parseEntry(value, now);
    if (entry && !entries.has(entry.draft.id)) entries.set(entry.draft.id, entry);
  }
  return [...entries.values()];
}

/** Whether `entries` were stored; not when storage is missing, full, or they are too long. */
function writeEntries(key: string, entries: readonly Entry[]): boolean {
  const text = JSON.stringify(entries.map(({ draft, createdAt }) => ({ ...draft, createdAt })));
  if (text.length > MAX_STORED_DRAFTS_LENGTH) return false;
  try {
    // Nothing to write, as when two tabs restore the same drafts at once.
    if (localStorage.getItem(key) === text) return true;
    localStorage.setItem(key, text);
    return true;
  } catch {
    return false;
  }
}

/** A lowercase id that is unique enough for a page's batches and drafts. */
export function localId(prefix: string): string {
  // getRandomValues works on plain http origins too, where randomUUID is missing.
  const random = [...crypto.getRandomValues(new Uint8Array(6))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${prefix}-${Date.now().toString(36)}-${random}`;
}

/**
 * `theirs`, a draft as another tab stored it, without the evidence this tab removed from it (`ours`): a new attempt,
 * as this tab may have sent its own with another text.
 */
function withoutRemovedEvidence(theirs: StoredDraft, ours: StoredDraft): StoredDraft {
  return theirs.evidence && !ours.evidence ? { ...theirs, attemptId: localId("attempt"), evidence: false } : theirs;
}

/**
 * One tab's draft tray in local storage, so it survives a reload. Other tabs on the origin share the stored list, so
 * a save changes only what this tab changed: it keeps drafts this tab does not know, and does not bring back one
 * another tab has sent or removed.
 */
export class DraftStore {
  readonly project: string | null;
  readonly #key: string;
  /** This tab's drafts that are (or were) stored, by id, each as it was then. */
  #known = new Map<string, { readonly json: string; readonly text: string; readonly createdAt: number }>();

  constructor(project: string | null) {
    this.project = project;
    this.#key = draftsStorageKey(project);
  }

  /** The stored drafts in tray order, at most `limit`, without the ones the tray holds; any others stay stored. */
  load(limit: number, held: ReadonlySet<string> = new Set()): StoredDraft[] {
    const entries = (readEntries(this.#key) ?? []).filter(({ draft }) => !held.has(draft.id)).slice(0, Math.max(0, limit));
    for (const entry of entries) this.#remember(entry);
    return entries.map((entry) => entry.draft);
  }

  /**
   * `drafts`, the tab's tray, brought up to date with what another tab did to the ones both hold: without those it sent
   * or removed, and with its edits. A draft this tab changed and could not store stays as it is, and so does one that is
   * only too old to be restored again, and the whole tray when nothing can be read (the page's storage was cleared).
   */
  sync(drafts: readonly StoredDraft[]): StoredDraft[] {
    const stored = readEntries(this.#key);
    if (stored === null) return [...drafts];
    const current = new Map(stored.map((entry) => [entry.draft.id, entry]));
    return drafts.flatMap((draft) => {
      const known = this.#known.get(draft.id);
      const entry = current.get(draft.id);
      // Its text was changed here, and is not stored yet.
      if (draft.text !== known?.text) return [entry && !entry.draft.evidence && draft.evidence ? { ...draft, evidence: false } : draft];
      if (entry && known.json !== JSON.stringify(draft)) {
        // Only its evidence was removed here: that holds for the text another tab stored meanwhile.
        if (!this.#overtaken(entry, draft)) return [draft];
        this.#remember(entry);
        return [withoutRemovedEvidence(entry.draft, draft)];
      }
      if (!entry) return Date.now() - known.createdAt > MAX_DRAFT_AGE_MS ? [draft] : [];
      this.#remember(entry);
      return [entry.draft];
    });
  }

  /**
   * The stored versions of the `drafts` whose text changed on both sides: here, in a way that could not be stored, and
   * since then in another tab. They count as known from now on, so the caller has to keep its own text of them elsewhere.
   */
  takeConflicts(drafts: readonly StoredDraft[]): StoredDraft[] {
    const stored = new Map((readEntries(this.#key) ?? []).map((entry) => [entry.draft.id, entry]));
    return drafts.flatMap((draft) => {
      const entry = stored.get(draft.id);
      if (!entry || !this.#overtaken(entry, draft) || draft.text === this.#known.get(draft.id)?.text) return [];
      this.#remember(entry);
      return [withoutRemovedEvidence(entry.draft, draft)];
    });
  }

  /** Whether another tab stored a text in `entry` that this tab, which holds it as `draft`, has not seen. */
  #overtaken(entry: Entry, draft: StoredDraft): boolean {
    return entry.draft.text !== this.#known.get(draft.id)?.text && entry.draft.text !== draft.text;
  }

  #remember({ draft, createdAt }: Entry): void {
    this.#known.set(draft.id, { json: JSON.stringify(draft), text: draft.text, createdAt });
  }

  /** Whether a `storage` event is about this tray. */
  concerns(event: StorageEvent): boolean {
    return event.key === this.#key;
  }

  /**
   * Stores `drafts`, the tab's whole tray in order, and drops the ones that have left it. A text another tab stored that
   * this tab has not seen is left as it is, for `sync` and `takeConflicts` to settle. Whether all of `drafts` was stored.
   */
  save(drafts: readonly StoredDraft[]): boolean {
    const stored = readEntries(this.#key);
    if (stored === null && drafts.length === 0) return true;
    const tray = new Map(drafts.map((draft) => [draft.id, draft]));
    const changed = (draft: StoredDraft) => this.#known.get(draft.id)?.json !== JSON.stringify(draft);
    // A draft that left this tray goes, unless another tab edited it since: that edit was not what this tab sent.
    const kept = (stored ?? []).filter(({ draft: { id, text } }) => tray.has(id) || this.#known.get(id)?.text !== text);
    const keptIds = new Set(kept.map(({ draft }) => draft.id));
    const now = Date.now();
    const overtaken = new Set<string>();
    const next = [
      ...kept.map((entry) => {
        const draft = tray.get(entry.draft.id);
        if (!draft || !changed(draft)) return entry;
        if (!this.#overtaken(entry, draft)) return { draft, createdAt: entry.createdAt };
        overtaken.add(draft.id);
        return { draft: withoutRemovedEvidence(entry.draft, draft), createdAt: entry.createdAt };
      }),
      // A draft whose text was stored and no longer is left through another tab. With no stored list at all, the page's
      // storage was cleared, and the tray is stored again.
      ...drafts.filter(({ id, text }) => !keptIds.has(id) && (stored === null || this.#known.get(id)?.text !== text)).map((draft) => ({ draft, createdAt: now })),
    ];
    if (writeEntries(this.#key, next)) {
      const times = new Map(next.map((entry) => [entry.draft.id, entry.createdAt]));
      const before = this.#known;
      this.#known = new Map();
      for (const draft of drafts) {
        if (overtaken.has(draft.id)) {
          const last = before.get(draft.id);
          if (last) this.#known.set(draft.id, last);
          continue;
        }
        const createdAt = times.get(draft.id) ?? before.get(draft.id)?.createdAt ?? now;
        // One the protocol refuses is not read back, which must not look as if another tab had removed it.
        if (parseEntry({ ...draft, createdAt }, createdAt)) this.#remember({ draft, createdAt });
      }
      return overtaken.size === 0;
    }
    // No room for what is new: evidence removed here still goes, and so do the drafts that left the tray.
    const without = kept.map((entry) => ({ ...entry, draft: withoutRemovedEvidence(entry.draft, tray.get(entry.draft.id) ?? entry.draft) }));
    if (stored !== null && !writeEntries(this.#key, without)) writeEntries(this.#key, kept);
    return false;
  }
}

/**
 * The comment one tab has open in its composer, so it survives a reload. Tabs share local storage, so each has its own
 * entry, under an id the tab keeps in session storage: a reload brings back this tab's comment, not another one's. A
 * duplicated tab starts with the same id, so a tab that finds another comment under its id takes a new one.
 */
export class ComposerStore {
  readonly project: string | null;
  readonly #key: string;
  /** The attempt of the comment this tab has stored, `null` for none; `undefined` until it has looked. A change makes a new one. */
  #attempt: string | null | undefined;

  constructor(project: string | null) {
    this.project = project;
    this.#key = project ? `${COMPOSER_STORAGE_KEY}:${project}` : COMPOSER_STORAGE_KEY;
  }

  load(): StoredDraft | null {
    const stored = this.#read();
    this.#attempt = stored?.attemptId ?? null;
    return stored;
  }

  /**
   * Whether a `storage` event is about this tab's comment: another tab changed or removed what is stored under its id.
   * One that went because too many tabs have a comment open does not count, or those tabs would take turns without end.
   */
  lostTo(event: StorageEvent): boolean {
    if (event.key !== this.#key || typeof this.#attempt !== "string") return false;
    const stored = this.#read();
    return stored ? stored.attemptId !== this.#attempt : (readEntries(this.#key) ?? []).length < MAX_STORED_COMPOSERS;
  }

  /**
   * Stores what the composer holds in place of what it held before; `null` once it is sent, moved to the tray or
   * cancelled. Whether it could be stored.
   */
  save(comment: Omit<StoredDraft, "id"> | null, newId: () => string): boolean {
    let id = this.#tab();
    const stored = this.#read();
    // A duplicated tab's, which stays.
    if (stored && this.#attempt !== undefined && stored.attemptId !== this.#attempt) id = null;
    const others = (readEntries(this.#key) ?? []).filter(({ draft }) => draft.id !== id);
    try {
      if (comment === null) {
        this.#attempt = null;
        // The id goes too: a duplicated tab may store its own comment under it again.
        sessionStorage.removeItem(this.#key);
        return id === null || writeEntries(this.#key, others);
      }
      if (id === null) sessionStorage.setItem(this.#key, id = newId());
    } catch {
      // Without session storage the tab could not find its comment again.
      return false;
    }
    if (!writeEntries(this.#key, [...others.slice(1 - MAX_STORED_COMPOSERS), { draft: { id, ...comment }, createdAt: Date.now() }])) return false;
    this.#attempt = this.#read()?.attemptId ?? null;
    return true;
  }

  #read(): StoredDraft | null {
    const id = this.#tab();
    return (id !== null && readEntries(this.#key)?.find(({ draft }) => draft.id === id)?.draft) || null;
  }

  #tab(): string | null {
    try {
      return sessionStorage.getItem(this.#key);
    } catch {
      return null;
    }
  }
}
