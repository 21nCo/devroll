import { feedbackDraftSchema, idSchema, safeParseMessage, SCHEMA_VERSION, type ActiveVariant, type FeedbackTarget } from "@iterbar/core";

/** Local storage key, per origin, holding the draft tray; a bar given a project adds the project (see {@link draftsStorageKey}). */
export const DRAFTS_STORAGE_KEY = "iterbar:drafts";

/** Session storage key, per tab and origin, holding the comment the composer has open; with a project, it is added as for drafts. */
export const COMPOSER_STORAGE_KEY = "iterbar:composer";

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

/** Whether a draft first stored at `createdAt` is too old to be restored. */
function isAged(createdAt: number, now: number): boolean {
  return now - createdAt > MAX_DRAFT_AGE_MS;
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
 * Reads one stored entry, or `null` for one that is malformed, too old (when `now` is given), or that the daemon would
 * refuse. A page address that is only too long is let through: the daemon refuses that draft at Send all, but its text is
 * the user's to keep.
 */
function parseEntry(value: unknown, now: number | null): Entry | null {
  if (typeof value !== "object" || value === null) return null;
  const { id, text, attemptId, evidence, target, pageUrl, activeVariants, sending, createdAt } = value as Record<string, unknown>;
  if (!idSchema.safeParse(id).success || typeof attemptId !== "string" || typeof evidence !== "boolean") return null;
  if (typeof createdAt !== "number" || !Number.isFinite(createdAt) || (now !== null && isAged(createdAt, now))) return null;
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
function readEntries(key: string, includeAged = false): Entry[] | null {
  let stored: unknown;
  try {
    const text = localStorage.getItem(key);
    if (text === null) return null;
    stored = text.length > MAX_STORED_DRAFTS_LENGTH ? null : JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(stored)) return null;
  const now = includeAged ? null : Date.now();
  const entries = new Map<string, Entry>();
  for (const value of stored) {
    const entry = parseEntry(value, now);
    if (entry && !entries.has(entry.draft.id)) entries.set(entry.draft.id, entry);
  }
  return [...entries.values()];
}

/** Whether nothing is stored under `key`; not when that cannot be told. */
function isMissing(key: string): boolean {
  try {
    return localStorage.getItem(key) === null;
  } catch {
    return false;
  }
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

/**
 * Runs `work`, which reads and writes stored trays, in this tab's turn: no other tab of the origin is in its own
 * meanwhile. One lock serves every project, as moving a tray writes two lists. Without locks (a plain http page other than
 * localhost), or when the browser refuses one, `work` runs at once.
 */
export function inDraftsTurn(work: () => void): void {
  // Missing on an insecure page, which the DOM types do not say.
  const locks = navigator.locks as LockManager | undefined;
  if (!locks) {
    work();
    return;
  }
  let started = false;
  const start = () => {
    started = true;
    work();
  };
  locks.request(DRAFTS_STORAGE_KEY, start).catch((error: unknown) => {
    // An error of `work` itself is not a refusal.
    if (started) throw error;
    start();
  });
}

/**
 * Runs `work` once no other tab is in its turn or waits for one, so all they have asked to store by then is stored, and
 * settles as it does. Its synchronous part runs in this tab's turn, so no other tab stores anything before that is done;
 * the lock is not kept for the rest. At once where work runs without locks.
 */
export function afterOtherDraftsTurns<T>(work: () => Promise<T>): Promise<T> {
  return new Promise((resolve) => {
    const locks = navigator.locks as LockManager | undefined;
    let started = false;
    const start = () => {
      started = true;
      resolve(work());
    };
    const request = async (granting: LockManager) => {
      while (!started) {
        // A tab may ask while this one waits, and is behind it then: only a lock that is free at once has nobody waiting.
        await granting.request(DRAFTS_STORAGE_KEY, { ifAvailable: true }, (lock) => {
          if (lock) start();
        });
        if (!started) await granting.request(DRAFTS_STORAGE_KEY, () => {});
      }
    };
    if (!locks) start();
    // Refused: turns run at once then, so nothing waits.
    else request(locks).catch(() => {
      if (!started) start();
    });
  });
}

/** A lowercase id that is unique enough for a page's batches and drafts. */
export function localId(prefix: string): string {
  // getRandomValues works on plain http origins too, where randomUUID is missing.
  const random = [...crypto.getRandomValues(new Uint8Array(6))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${prefix}-${Date.now().toString(36)}-${random}`;
}

/**
 * The attempt id of a draft once the evidence is taken off the one sent as `previous`. The same in every tab, so the daemon
 * files the draft once whichever of them sends it; and shorter, so it fits in a full stored list, `"false"` being longer
 * than `"true"`.
 */
export function attemptWithoutEvidence(previous: string): string {
  return previous.slice(0, -1);
}

/** `draft` without evidence: a new attempt when it had some, as the tab that removed it may have sent its own with another text. */
function evidenceOff(draft: StoredDraft): StoredDraft {
  return draft.evidence ? { ...draft, attemptId: attemptWithoutEvidence(draft.attemptId), evidence: false } : draft;
}

/** `draft`, one tab's version of a draft, without the evidence that was removed from `other`, another tab's version. */
function withoutRemovedEvidence(draft: StoredDraft, other: StoredDraft): StoredDraft {
  return other.evidence ? draft : evidenceOff(draft);
}

/**
 * Takes the evidence off the drafts `removed`, by id, in every project's stored list: another tab may have moved one to a
 * project this tab does not know of. Entries too old to be restored count too, and go when a list has no room otherwise.
 * The ids of those a list still holds with evidence, as it could not be written.
 */
export function removeStoredEvidence(removed: ReadonlySet<string>): ReadonlySet<string> {
  const refused = new Set<string>();
  if (removed.size === 0) return refused;
  let keys: string[];
  try {
    keys = Object.keys(localStorage).filter((key) => key === DRAFTS_STORAGE_KEY || key.startsWith(`${DRAFTS_STORAGE_KEY}:`));
  } catch {
    // Without storage no draft is stored.
    return refused;
  }
  const now = Date.now();
  for (const key of keys) {
    const stored = readEntries(key, true) ?? [];
    const attached = stored.filter(({ draft }) => draft.evidence && removed.has(draft.id));
    if (attached.length === 0) continue;
    const next = stored.map((entry) => (removed.has(entry.draft.id) ? { ...entry, draft: evidenceOff(entry.draft) } : entry));
    const fresh = next.filter(({ createdAt }) => !isAged(createdAt, now));
    if (!writeEntries(key, next) && (fresh.length === next.length || !writeEntries(key, fresh))) {
      for (const { draft } of attached) refused.add(draft.id);
    }
  }
  return refused;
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
  #known = new Map<string, { readonly json: string; readonly text: string; readonly attemptId: string; readonly createdAt: number }>();

  constructor(project: string | null) {
    this.project = project;
    this.#key = draftsStorageKey(project);
  }

  /**
   * The stored drafts in tray order, at most `limit`, without the ones the tray holds; any others stay stored. One in
   * `replaced`, the earlier texts by id of drafts this tab has since removed or edited, is not loaded either: the next
   * `save` drops it, or stores the edit in its place, unless another text is stored here.
   */
  load(limit: number, held: ReadonlySet<string> = new Set(), replaced: ReadonlyMap<string, string> = new Map()): StoredDraft[] {
    const stored = readEntries(this.#key) ?? [];
    const isReplaced = ({ draft }: Entry) => replaced.get(draft.id) === draft.text;
    for (const entry of stored.filter(isReplaced)) this.#remember(entry);
    const entries = stored.filter((entry) => !held.has(entry.draft.id) && !isReplaced(entry)).slice(0, Math.max(0, limit));
    for (const entry of entries) this.#remember(entry);
    return entries.map((entry) => entry.draft);
  }

  /**
   * `drafts`, the tab's tray, brought up to date with what another tab did to the ones both hold: without those it sent
   * or removed, and with its edits. A draft this tab changed and could not store stays as it is, and so does one that is
   * only too old to be restored again, and the whole tray when nothing can be read (the page's storage was cleared).
   * Whether one that stays goes without evidence is for {@link DraftStore.lost} to say.
   */
  sync(drafts: readonly StoredDraft[]): StoredDraft[] {
    const stored = readEntries(this.#key, true);
    if (stored === null) return [...drafts];
    const current = new Map(stored.map((entry) => [entry.draft.id, entry]));
    const now = Date.now();
    return drafts.flatMap((draft) => {
      const known = this.#known.get(draft.id);
      const entry = current.get(draft.id);
      // Its text was changed here, and is not stored yet.
      if (draft.text !== known?.text) return [draft];
      if (!entry) return isAged(known.createdAt, now) ? [draft] : [];
      // Only its evidence was removed here, which holds for the text another tab stored meanwhile.
      if (known.json !== JSON.stringify(draft) && !this.#overtaken(entry, draft)) return [draft];
      this.#remember(entry);
      return [withoutRemovedEvidence(entry.draft, draft)];
    });
  }

  /**
   * The stored versions of the `drafts` whose text changed on both sides: here, in a way that could not be stored, and
   * since then in another tab. They count as known from now on, so the caller has to keep its own text of them elsewhere.
   */
  takeConflicts(drafts: readonly StoredDraft[]): StoredDraft[] {
    const stored = new Map((readEntries(this.#key, true) ?? []).map((entry) => [entry.draft.id, entry]));
    return drafts.flatMap((draft) => {
      const entry = stored.get(draft.id);
      if (!entry || !this.#overtaken(entry, draft) || draft.text === this.#known.get(draft.id)?.text) return [];
      this.#remember(entry);
      return [withoutRemovedEvidence(entry.draft, draft)];
    });
  }

  /**
   * What `drafts` lost through other tabs, told from one read of the list of each of `stores`: the one of the tray's project
   * and those of the projects it is leaving.
   *
   * `gone`, by id: a store knew the draft as it is here, and no list holds it any more, so another tab sent or removed it.
   * None is when a list cannot be read, and neither is one that is only too old to be restored: any tab's save drops those.
   *
   * `bare`: the ones that lose their evidence, without it. The caller takes it off its own too. A draft stored without it is
   * given as stored. One that is changed here, or too old, and is missing from a list that had it is a new attempt: another
   * tab may have taken the evidence off before it removed or sent the draft, which can no longer be told. A text kept under
   * an id of its own, not stored yet, goes by the draft it was a text of: its id is in `sources`, by the kept text's.
   */
  static lost(drafts: readonly StoredDraft[], stores: readonly DraftStore[], sources: ReadonlyMap<string, string> = new Map()): {
    readonly gone: ReadonlySet<string>; readonly bare: readonly StoredDraft[];
  } {
    const now = Date.now();
    const lists = stores.map((store) => ({ known: store.#known, current: store.#entries() }));
    const readable = lists.every(({ current }) => current !== null);
    const gone = new Set<string>();
    const bare = drafts.flatMap((draft) => {
      const held = lists.flatMap(({ current }) => current?.get(draft.id) ?? []);
      const off = held.find((entry) => !entry.draft.evidence);
      if (off) return draft.evidence ? [off.draft] : [];
      /** What each list that had the draft `id`, and no longer does, held of it. */
      const missing = (id: string) => lists.flatMap(({ known, current }) => (current && !current.has(id) && known.get(id)) || []);
      const left = missing(draft.id);
      const asHere = left.filter(({ text, createdAt }) => text === draft.text && !isAged(createdAt, now));
      if (readable && held.length === 0 && asHere.length > 0) {
        gone.add(draft.id);
        return [];
      }
      const source = sources.get(draft.id);
      const sourceLost = source !== undefined &&
        (missing(source).length > 0 || lists.some(({ current }) => current?.get(source)?.draft.evidence === false));
      return draft.evidence && (left.length > asHere.length || sourceLost) ? [evidenceOff(draft)] : [];
    });
    return { gone, bare };
  }

  /** The stored entries, aged ones included, by id; `null` when they cannot be read, or the page's storage was cleared. */
  #entries(): Map<string, Entry> | null {
    const entries = readEntries(this.#key, true);
    if (entries === null && (this.#known.size > 0 || !isMissing(this.#key))) return null;
    return new Map((entries ?? []).map((entry) => [entry.draft.id, entry]));
  }

  /** Whether another tab stored a text in `entry` that this tab, which holds it as `draft`, has not seen. */
  #overtaken(entry: Entry, draft: StoredDraft): boolean {
    return entry.draft.text !== this.#known.get(draft.id)?.text && entry.draft.text !== draft.text;
  }

  #remember({ draft, createdAt }: Entry): void {
    this.#known.set(draft.id, { json: JSON.stringify(draft), text: draft.text, attemptId: draft.attemptId, createdAt });
  }

  /** Whether the draft `id` is (or was) stored here, so another tab may have changed it. */
  knows(id: string): boolean {
    return this.#known.has(id);
  }

  /** The draft `id` is gone and leaves the tray: should another tab store it here again, it is not this tab's to remove. */
  forget(id: string): void {
    this.#known.delete(id);
  }

  /** Whether a `storage` event is about this tray. */
  concerns(event: StorageEvent): boolean {
    return event.key === this.#key;
  }

  /**
   * Stores `drafts`, the tab's whole tray in order, and drops the ones that have left it. A text another tab stored that
   * this tab has not seen is left as it is, for `sync` and `takeConflicts` to settle, and evidence another tab removed
   * stays removed. So does evidence removed here, from the drafts in `withdrawn`, by id: one of them may have left the tray
   * since, and stay stored for another tab's text. One in `cancelled`, by id, left as the edit it was kept for was
   * cancelled: it stays stored when another tab changed anything of it, even only its evidence. One in `gone`, by id, is
   * still in the tray but was sent or removed by another tab: it counts as stored here before, and is not stored again. A
   * draft that is too old to be restored stays stored too when it is unchanged, or this tab would take its own save for a
   * removal by another, or when its stored text is one this tab has not seen; it goes when what is new needs the room.
   * Whether all of `drafts` was stored, apart from those.
   */
  save(
    drafts: readonly StoredDraft[], withdrawn: ReadonlySet<string> = new Set(), cancelled: ReadonlySet<string> = new Set(),
    gone: ReadonlySet<string> = new Set(),
  ): boolean {
    const now = Date.now();
    const tray = new Map(drafts.map((draft) => [draft.id, draft]));
    const changed = (draft: StoredDraft) => this.#known.get(draft.id)?.json !== JSON.stringify(draft);
    /** The drafts that were too old and are changed here: stored as new ones, so their time starts again. */
    const renewed = new Set<string>();
    const stored = readEntries(this.#key, true)?.filter((entry) => {
      const draft = tray.get(entry.draft.id);
      if (!isAged(entry.createdAt, now)) return true;
      if (draft && changed(draft) && !this.#overtaken(entry, draft)) renewed.add(draft.id);
      return draft !== undefined && !renewed.has(draft.id);
    }) ?? null;
    if (stored === null && drafts.length === 0) return true;
    // A draft that left this tray goes, unless another tab edited it since: that edit was not what this tab sent.
    const kept = (stored ?? []).filter(({ draft: { id, text, attemptId } }) => {
      const known = this.#known.get(id);
      // Every change makes a new attempt.
      return tray.has(id) || known?.text !== text || (cancelled.has(id) && known.attemptId !== attemptId);
    });
    const left = (entry: Entry) => (withdrawn.has(entry.draft.id) ? { ...entry, draft: evidenceOff(entry.draft) } : entry);
    const keptIds = new Set(kept.map(({ draft }) => draft.id));
    const overtaken = new Set<string>();
    const next = [
      ...kept.map((entry) => {
        const draft = tray.get(entry.draft.id);
        if (!draft || !changed(draft)) return left(entry);
        if (!this.#overtaken(entry, draft)) return { draft: withoutRemovedEvidence(draft, entry.draft), createdAt: entry.createdAt };
        overtaken.add(draft.id);
        return { draft: withoutRemovedEvidence(entry.draft, draft), createdAt: entry.createdAt };
      }),
      // A draft whose text was stored and no longer is left through another tab. With no stored list at all, the page's
      // storage was cleared, and the tray is stored again.
      ...drafts.filter(({ id, text }) => !keptIds.has(id) && !gone.has(id) && (stored === null || renewed.has(id) || this.#known.get(id)?.text !== text)).map((draft) => ({ draft, createdAt: now })),
    ];
    const fresh = next.filter(({ createdAt }) => !isAged(createdAt, now));
    if (writeEntries(this.#key, next) || (fresh.length < next.length && writeEntries(this.#key, fresh))) {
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
    const without = kept.map(left).map((entry) => ({ ...entry, draft: withoutRemovedEvidence(entry.draft, tray.get(entry.draft.id) ?? entry.draft) }));
    if (stored !== null && !writeEntries(this.#key, without)) writeEntries(this.#key, kept);
    return false;
  }
}

/**
 * The comment one tab has open in its composer, so it survives a reload. It is in session storage, so no other tab can
 * change or remove it; a duplicated tab starts with a copy of its own. Frames of a tab share that storage, and have no
 * name that survives a reload of the whole page, so a bar in a frame stores nothing.
 *
 * A page that Back brings out of the browser's memory may find the comment of a later page: it is not this page's to
 * change or remove until it is loaded.
 */
export class ComposerStore {
  readonly project: string | null;
  readonly #key: string;
  /** The attempt of the comment this page last loaded or stored; a change to a comment makes a new one. */
  #own: string | null = null;

  constructor(project: string | null) {
    this.project = project;
    this.#key = project ? `${COMPOSER_STORAGE_KEY}:${project}` : COMPOSER_STORAGE_KEY;
  }

  load(): StoredDraft | null {
    const stored = this.#read() ?? null;
    this.#own = stored?.attemptId ?? null;
    return stored;
  }

  /** Whether a later page of the tab changed or removed what this one stored. */
  get changedLater(): boolean {
    const stored = this.#read();
    // One that is there but cannot be used, as when it is too old, was not removed.
    if (stored === undefined || (stored === null && sessionStorage.getItem(this.#key) !== null)) return false;
    return (stored?.attemptId ?? null) !== this.#own;
  }

  /** Stores what the composer holds; `null` once it is sent, moved to the tray or cancelled. Whether it could be stored. */
  save(comment: Omit<StoredDraft, "id"> | null): boolean {
    const stored = this.#read();
    if (stored === undefined || (stored && stored.attemptId !== this.#own)) return false;
    try {
      if (comment === null) sessionStorage.removeItem(this.#key);
      else sessionStorage.setItem(this.#key, JSON.stringify({ id: "composer", ...comment, createdAt: Date.now() }));
    } catch {
      return false;
    }
    this.#own = comment?.attemptId ?? null;
    return true;
  }

  /** What is stored; `null` for none, `undefined` when that cannot be told. */
  #read(): StoredDraft | null | undefined {
    if (window.parent !== window) return undefined;
    let value: string | null;
    try {
      value = sessionStorage.getItem(this.#key);
    } catch {
      return undefined;
    }
    try {
      return parseEntry(JSON.parse(value ?? "null"), Date.now())?.draft ?? null;
    } catch {
      return null;
    }
  }
}
