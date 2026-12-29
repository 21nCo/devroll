import { feedbackDraftSchema, idSchema, safeParseMessage, SCHEMA_VERSION, type ActiveVariant, type FeedbackTarget } from "@iterbar/core";

/** Local storage key, per origin, holding the draft tray; a bar given a project adds the project (see {@link draftsStorageKey}). */
export const DRAFTS_STORAGE_KEY = "iterbar:drafts";

/** Session storage key, per tab and origin, holding the comment the composer has open; with a project, it is added as for drafts. */
export const COMPOSER_STORAGE_KEY = "iterbar:composer";

/** Stored drafts older than this are dropped when they are read. */
export const MAX_DRAFT_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * How long the stored list keeps the mark of a draft that was sent or removed. Longer than a draft is restored, so a tab that
 * still shows the draft after its seven days finds the mark. A tab that runs is told of a mark at once, in whichever project's
 * list it is, and every tab reads the marks before it sends: only one that did not run at all for this long (asleep, or frozen
 * by the browser) can hold the draft without finding its mark. The draft then counts as only too old: it stays in that tab's tray, and goes without
 * evidence as a new attempt, if its user sends it.
 */
export const MAX_DRAFT_MARK_AGE_MS = 30 * 24 * 60 * 60 * 1000;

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
  /** The stored revisions of it that edits replaced: a tab that still holds one lets go of it once this is sent or removed. */
  readonly superseded?: readonly string[];
  /** A composer's comment that was being sent, with no answer yet. */
  readonly sending?: true;
}

interface Entry {
  readonly draft: StoredDraft;
  /** When it was first stored, in ms since the epoch. */
  readonly createdAt: number;
}

/** A draft's text revision, regardless of whether it still has evidence. */
type DraftRevision = Pick<StoredDraft, "id" | "attemptId" | "evidence">;

/** A draft that was sent or removed here, as it was when it was posted or left the tray. */
export type DepartedDraft = DraftRevision & Pick<StoredDraft, "text" | "superseded"> & {
  readonly sent: boolean;
  /** The revisions it was stored as then: another one with its text is a later change by another tab. */
  readonly storedAs?: readonly string[];
};

/** Its attempt with no evidence, stable when a tab moves it or takes its evidence off. */
function revisionOf({ attemptId, evidence }: DraftRevision): string {
  return evidence ? attemptWithoutEvidence(attemptId) : attemptId;
}

/** A mark holds the revision and when it left, without any of the draft's content. */
interface Mark {
  readonly id: string;
  readonly revision: string;
  readonly goneAt: number;
}

/** The marks of the drafts that were sent or removed, keyed by id and revision. */
type Marks = ReadonlyMap<string, Mark>;

interface StoredList {
  readonly entries: readonly Entry[];
  readonly marks: Marks;
}

/** Whether a draft first stored at `createdAt` is too old to be restored. */
function isAged(createdAt: number, now: number): boolean {
  return now - createdAt > MAX_DRAFT_AGE_MS;
}

/** Whether `value` can be a revision: stripping the last character from a valid attempt can yield an empty value or a reserved name. */
const isRevision = (value: unknown): value is string => typeof value === "string" && /^[a-z0-9_-]{0,128}$/.test(value);

const markKey = (id: string, revision: string): string => `${id}:${revision}`;

function isMarked(marks: Marks, draft: DraftRevision): boolean {
  return marks.has(markKey(draft.id, revisionOf(draft)));
}

function addMark(marks: Map<string, Mark>, mark: Mark): void {
  const key = markKey(mark.id, mark.revision);
  const previous = marks.get(key);
  if (!previous || mark.goneAt > previous.goneAt) marks.set(key, mark);
}

function markOf(draft: DraftRevision, goneAt: number): Mark {
  return { id: draft.id, revision: revisionOf(draft), goneAt };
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
  const { id, text, attemptId, evidence, target, pageUrl, activeVariants, superseded, sending, createdAt } = value as Record<string, unknown>;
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
      ...(Array.isArray(superseded) && superseded.every(isRevision) ? { superseded } : {}),
      ...(sending === true ? { sending } : {}),
    },
    createdAt,
  };
}

/** Reads one stored mark, or `null` for one that is malformed. */
function parseMark(value: unknown): Mark | null {
  if (typeof value !== "object" || value === null || Object.keys(value).length !== 3) return null;
  const { id, goneAt, revision } = value as Record<string, unknown>;
  if (!idSchema.safeParse(id).success || typeof goneAt !== "number" || !Number.isFinite(goneAt)) return null;
  if (!isRevision(revision)) return null;
  return { id: id as string, goneAt, revision };
}

/** The list stored under `key`; `null` when nothing is, or nothing readable. */
function readList(key: string, includeAged = false): StoredList | null {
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
  const marks = new Map<string, Mark>();
  for (const value of stored) {
    const entry = parseEntry(value, includeAged ? null : now);
    if (entry && !entries.has(entry.draft.id)) entries.set(entry.draft.id, entry);
    const mark = entry ? null : parseMark(value);
    if (mark && now - mark.goneAt <= MAX_DRAFT_MARK_AGE_MS) addMark(marks, mark);
  }
  return { entries: [...entries.values()], marks };
}

/** The drafts stored under `key`; `null` when nothing is, or nothing readable. */
function readEntries(key: string, includeAged = false): readonly Entry[] | null {
  return readList(key, includeAged)?.entries ?? null;
}

/** Whether a project's list is stored under `key`. */
function isDraftsKey(key: string): boolean {
  return key === DRAFTS_STORAGE_KEY || key.startsWith(`${DRAFTS_STORAGE_KEY}:`);
}

/** Whether a `storage` event is about a stored tray, of any project: a draft of this one may have been sent from another. */
export function concernsDrafts(event: StorageEvent): boolean {
  return event.key !== null && isDraftsKey(event.key);
}

/** The keys of every project's stored list; none without storage. */
function draftKeys(): string[] {
  try {
    return Object.keys(localStorage).filter(isDraftsKey);
  } catch {
    return [];
  }
}

/** Reclaims departure marks and revision history under the draft lock. */
function dropStoredHistory(key: string): string | undefined {
  try {
    const raw = localStorage.getItem(key);
    const list: unknown = raw && raw.length <= MAX_STORED_DRAFTS_LENGTH ? JSON.parse(raw) : null;
    if (!Array.isArray(list) || raw === null) return;
    const entries: unknown[] = list.filter((entry: unknown) => !parseMark(entry));
    let changed = entries.length !== list.length;
    for (const entry of entries) {
      if (!entry || typeof entry !== "object" || !Object.hasOwn(entry, "superseded")) continue;
      Reflect.deleteProperty(entry, "superseded");
      changed = true;
    }
    if (!changed) return;
    localStorage.setItem(key, JSON.stringify(entries));
    return raw;
  } catch { /* A list that cannot be read or written stays as it is. */ }
}

/** The marks of every project's list: the tab that sent a draft may have moved it to a project this one does not know of. */
function allMarks(): Marks {
  const all = new Map<string, Mark>();
  for (const key of draftKeys()) {
    for (const mark of readList(key)?.marks.values() ?? []) addMark(all, mark);
  }
  return all;
}

/** Whether nothing is stored under `key`; not when that cannot be told. */
function isMissing(key: string): boolean {
  try {
    return localStorage.getItem(key) === null;
  } catch {
    return false;
  }
}

/** Whether the list fits and can be written to storage. */
function writeList(key: string, entries: readonly Entry[], marks: Marks): boolean {
  const text = JSON.stringify([...entries.map(({ draft, createdAt }) => ({ ...draft, createdAt })), ...marks.values()]);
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

/** What the lock of a sent draft is named, before its draft and attempt IDs; see {@link holdSent}. */
const SENT_LOCK_PREFIX = "iterbar:sent:";

/** The page's locks, when it can also be asked which ones the origin's tabs have. */
function queriedLocks(): LockManager | null {
  const locks = navigator.locks as Partial<LockManager> | undefined;
  return typeof locks?.query === "function" ? (locks as LockManager) : null;
}

/**
 * Tells the other tabs that draft `id` was sent as `attemptId`, until its mark is stored: by a lock this tab has until it calls
 * what is returned, or closes. Asked for as soon as the daemon has answered. While it has not, no tab can tell: two that said
 * so before they post would each withdraw the draft for the other. So a tab that posts in that moment, after this one took
 * the evidence off a draft whose stored copy still has it, files it a second time.
 */
export function holdSent(attemptId: string, id: string): () => void {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  queriedLocks()?.request(`${SENT_LOCK_PREFIX}${markKey(id, attemptId)}`, { mode: "shared" }, () => held).catch(() => {});
  return release;
}

/** Runs `work` with the attempts other tabs sent and could not mark; at once, with none, where that cannot be asked. */
export function withSentAttempts<T>(work: (sent: readonly string[]) => T): T | Promise<T> {
  const locks = queriedLocks();
  if (!locks) return work([]);
  return locks.query().then(({ held = [], pending = [] }) => [...held, ...pending].flatMap(({ name }) =>
    (name?.startsWith(SENT_LOCK_PREFIX) ? [name.slice(SENT_LOCK_PREFIX.length)] : [])), () => []).then(work);
}

/** Whether draft `id` is one of `sent` as `attemptId`, with its evidence or without. */
export function wasSent(attemptId: string, sent: readonly string[], id: string): boolean {
  const key = markKey(id, attemptId);
  return sent.some((each) => each === key || attemptWithoutEvidence(each) === key || each === markKey(id, attemptWithoutEvidence(attemptId)));
}

/**
 * Runs `work` once no other tab is in its turn or waits for one, so all they have asked to store by then is stored, and
 * settles as it does. It is given the attempts of {@link withSentAttempts}. Its synchronous part runs in this tab's turn, so no
 * other tab stores anything before that is done; the lock is not kept for the rest. At once where work runs without locks.
 */
export function afterOtherDraftsTurns<T>(work: (sent: readonly string[]) => Promise<T>): Promise<T> {
  return new Promise((resolve) => {
    const locks = navigator.locks as LockManager | undefined;
    let started = false;
    const start = (sent: readonly string[]) => {
      started = true;
      resolve(work(sent));
    };
    const request = async (granting: LockManager) => {
      while (!started) {
        // A tab may ask while this one waits, and is behind it then: only a lock that is free at once has nobody waiting.
        await granting.request(DRAFTS_STORAGE_KEY, { ifAvailable: true }, (lock) => (lock ? withSentAttempts(start) : undefined));
        if (!started) await granting.request(DRAFTS_STORAGE_KEY, () => {});
      }
    };
    if (!locks) start([]);
    // Refused: turns run at once then, so nothing waits.
    else request(locks).catch(() => {
      if (!started) start([]);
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
 * The ids of those a list still holds with evidence, as it could not be written. The tab's `stores` learn what was taken off
 * in their lists, so it does not look like another tab's change.
 */
export function removeStoredEvidence(removed: ReadonlySet<string>, stores: readonly DraftStore[] = []): ReadonlySet<string> {
  const refused = new Set<string>();
  if (removed.size === 0) return refused;
  const now = Date.now();
  // Without storage no draft is stored.
  for (const key of draftKeys()) {
    const { entries: stored, marks } = readList(key, true) ?? { entries: [], marks: new Map<string, Mark>() };
    const attached = stored.filter(({ draft }) => draft.evidence && removed.has(draft.id));
    if (attached.length === 0) continue;
    const next = stored.map((entry) => (removed.has(entry.draft.id) ? { ...entry, draft: evidenceOff(entry.draft) } : entry));
    const fresh = next.filter(({ createdAt }) => !isAged(createdAt, now));
    if (writeList(key, next, marks) || (fresh.length < next.length && writeList(key, fresh, marks))) {
      for (const store of stores) store.tookEvidence(key, attached.map(({ draft }) => draft.id));
    } else {
      for (const { draft } of attached) refused.add(draft.id);
    }
  }
  return refused;
}

/**
 * Takes departed revisions out of the lists of other projects, with a mark. Another tab may have moved one while
 * this tab waited its turn or waited for the daemon. Returns the ids whose lists refused the write.
 */
export function markCopies(departed: readonly DepartedDraft[], projects: readonly (string | null)[]): ReadonlySet<string> {
  const refused = new Set<string>();
  if (departed.length === 0) return refused;
  const own = new Set(projects.map(draftsStorageKey));
  const now = Date.now();
  const leaving = new Map(departed.map((draft) => [markKey(draft.id, revisionOf(draft)), draft.text]));
  const isCopy = ({ draft }: Entry) => leaving.get(markKey(draft.id, revisionOf(draft))) === draft.text;
  for (const key of draftKeys()) {
    const list = own.has(key) ? null : readList(key, true);
    if (!list) continue;
    const copies = list.entries.filter(isCopy);
    if (copies.length === 0) continue;
    const marks = new Map(list.marks);
    for (const { draft } of copies) addMark(marks, markOf(draft, now));
    if (writeList(key, list.entries.filter((entry) => !isCopy(entry)), marks)) continue;
    for (const { draft } of copies) refused.add(draft.id);
  }
  return refused;
}

/**
 * The revisions, as mark keys, that lists of projects other than `projects` hold. Another tab moved such a draft there before
 * it was edited here, so the edit did not replace it.
 */
export function heldElsewhere(projects: readonly (string | null)[]): ReadonlySet<string> {
  const own = new Set(projects.map(draftsStorageKey));
  return new Set(draftKeys().filter((key) => !own.has(key)).flatMap((key) =>
    (readEntries(key, true) ?? []).map(({ draft }) => markKey(draft.id, revisionOf(draft)))));
}

/** What a tab knows of its tray besides the drafts, each by draft id; see {@link DraftStore.save}. */
export interface TrayChanges {
  readonly withdrawn?: ReadonlySet<string>;
  readonly cancelled?: ReadonlySet<string>;
  readonly gone?: ReadonlySet<string>;
  readonly left?: ReadonlyMap<string, DepartedDraft>;
  /** The tray already moved away, but this source list refused to drop its copies. */
  readonly retryMoveCleanup?: boolean;
  /** See {@link heldElsewhere}. */
  readonly elsewhere?: ReadonlySet<string>;
}

/** A draft as a tab last knew it to be stored. */
interface Known {
  readonly json: string;
  readonly text: string;
  readonly attemptId: string;
  readonly createdAt: number;
  readonly revision: string;
}

/**
 * One tab's draft tray in local storage, so it survives a reload. Other tabs on the origin share the stored list, so
 * a save changes only what this tab changed: it keeps drafts this tab does not know, and does not bring back one
 * another tab has sent or removed. A draft a tab sends or removes leaves a mark in the list, by which every other tab can
 * tell it from one that only became too old, however late it looks.
 */
export class DraftStore {
  readonly project: string | null;
  readonly #key: string;
  /** This tab's drafts that are (or were) stored, by id, each as it was then. */
  #known = new Map<string, Known>();
  /** Departures whose marks are pending even though their old drafts are no longer known. */
  readonly #unmarked = new Map<string, DepartedDraft>();

  constructor(project: string | null) {
    this.project = project;
    this.#key = draftsStorageKey(project);
  }

  /**
   * The stored drafts in tray order, at most `limit`, without the ones the tray holds; any others stay stored. One in
   * `replaced`, the earlier texts by id of drafts this tab has since removed or edited, is not loaded either: the next
   * `save` drops it, or stores the edit in its place, unless another text is stored here. One in `left`, by id, was sent or
   * removed here: when another text of it is loaded, the mark of the first is still to be stored.
   */
  load(limit: number, held: ReadonlySet<string> = new Set(), replaced: ReadonlyMap<string, string> = new Map(), left: ReadonlyMap<string, DepartedDraft> = new Map(), cancelled: ReadonlySet<string> = new Set()): StoredDraft[] {
    const stored = readEntries(this.#key) ?? [];
    const marks = allMarks();
    const isReplaced = ({ draft }: Entry) => replaced.get(draft.id) === draft.text;
    for (const entry of stored.filter(isReplaced)) this.#remember(entry);
    const entries = stored.filter((entry) => {
      const { draft } = entry;
      const departed = left.get(draft.id);
      return !held.has(draft.id) && !isReplaced(entry) && !isMarked(marks, draft) &&
        (!departed || departed.text !== draft.text || revisionOf(departed) !== revisionOf(draft));
    }).slice(0, Math.max(0, limit));
    for (const entry of entries) {
      const departed = left.get(entry.draft.id);
      if (departed && this.#known.has(departed.id) && !cancelled.has(departed.id)) this.#unmarked.set(markKey(departed.id, revisionOf(departed)), departed);
      this.#remember(entry);
    }
    return entries.map((entry) => entry.draft);
  }

  /**
   * `drafts`, the tab's tray, brought up to date with what another tab did to the ones both hold: without those it sent
   * or removed, and with its edits. A draft this tab changed and could not store stays as it is, and so does one that is
   * only too old to be restored again, without a mark, and the whole tray when nothing can be read (the page's storage was
   * cleared). Whether one that stays goes without evidence is for {@link DraftStore.lost} to say.
   */
  sync(drafts: readonly StoredDraft[]): StoredDraft[] {
    const stored = readEntries(this.#key, true);
    if (stored === null) return [...drafts];
    const current = new Map(stored.map((entry) => [entry.draft.id, entry]));
    const now = Date.now();
    const marks = allMarks();
    return drafts.flatMap((draft) => {
      const known = this.#known.get(draft.id);
      const entry = current.get(draft.id);
      // Its text was changed here, and is not stored yet.
      const marked = isMarked(marks, draft);
      if (!marked && draft.text !== known?.text) return [draft];
      if (!entry) return !marked && known && isAged(known.createdAt, now) ? [draft] : [];
      if (isMarked(marks, entry.draft)) return marked ? [] : [draft];
      // Only its evidence was removed here, which holds for the text another tab stored meanwhile.
      if (!marked && known?.json !== JSON.stringify(draft) && !this.#overtaken(entry, draft)) return [draft];
      this.#remember(entry);
      // Reclaiming history elsewhere leaves this revision in the tray and lets a later save restore its history.
      if (!marked && draft.superseded && !entry.draft.superseded && entry.draft.text === draft.text &&
        entry.draft.attemptId === draft.attemptId && entry.draft.evidence === draft.evidence) return [draft];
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
   * One that is too old to be restored is only when it has a mark, as any tab's save drops those. Without a mark, none is
   * when a list cannot be read.
   *
   * `bare`: the ones that lose their evidence, without it. The caller takes it off its own too. A draft stored without it is
   * given as stored. One that is changed here, or too old and without a mark, and is missing from a list that had it is a new
   * attempt: another tab may have taken the evidence off before it removed or sent the draft, which can no longer be told. So
   * is one changed here when all that is still stored of it has a mark, as the list refused to drop it. A text kept under an
   * id of its own, not stored yet, goes by the draft it was a text of: its id is in `sources`, by the kept text's.
   */
  static lost(drafts: readonly StoredDraft[], stores: readonly DraftStore[], sources: ReadonlyMap<string, string> = new Map()): {
    readonly gone: ReadonlySet<string>; readonly bare: readonly StoredDraft[];
  } {
    const now = Date.now();
    const lists = stores.map((store) => ({ known: store.#known, current: store.#entries() }));
    const readable = lists.every(({ current }) => current !== null);
    const gone = new Set<string>();
    // Read after the lists, so a draft that left one of them meanwhile is found here.
    const marks = drafts.length > 0 ? allMarks() : new Map<string, Mark>();
    const bare = drafts.flatMap((draft) => {
      const held = lists.flatMap(({ current }) => current?.get(draft.id) ?? []);
      /** What each list that had the draft `id`, and no longer does, held of it. */
      const missing = (id: string) => lists.flatMap(({ known, current }) => (current && !current.has(id) && known.get(id)) || []);
      const left = missing(draft.id);
      // Only the current project can supply a replacement to sync or Send all.
      const replacement = lists[0]?.current?.get(draft.id);
      if (isMarked(marks, draft) && (!replacement || isMarked(marks, replacement.draft))) {
        gone.add(draft.id);
        return [];
      }
      const off = held.find((entry) => !entry.draft.evidence && !isMarked(marks, entry.draft));
      if (off) return draft.evidence ? [off.draft] : [];
      const asHere = left.filter(({ text, createdAt }) => text === draft.text && !isAged(createdAt, now));
      if (readable && held.length === 0 && asHere.length > 0) {
        gone.add(draft.id);
        return [];
      }
      /** Whether all that the lists still hold of the draft `id` was sent or removed. */
      const onlyMarked = (id: string) => {
        const each = lists.flatMap(({ current }) => current?.get(id) ?? []);
        return each.length > 0 && each.every((entry) => isMarked(marks, entry.draft));
      };
      const source = sources.get(draft.id);
      const sourceLost = source !== undefined &&
        (missing(source).length > 0 || onlyMarked(source) || lists.some(({ current }) => current?.get(source)?.draft.evidence === false));
      return draft.evidence && (left.length > asHere.length || onlyMarked(draft.id) || sourceLost) ? [evidenceOff(draft)] : [];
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
    this.#known.set(draft.id, { json: JSON.stringify(draft), text: draft.text, attemptId: draft.attemptId, createdAt, revision: revisionOf(draft) });
  }

  /** Whether the draft `id` is (or was) stored here, so another tab may have changed it. */
  knows(id: string): boolean {
    return this.#known.has(id);
  }

  /** The text the draft `id` had when it was last stored here, as far as this tab knows. */
  textOf(id: string): string | undefined {
    return this.#known.get(id)?.text;
  }

  /** The revision the draft `id` had when it was last stored here, as far as this tab knows. */
  revisionOf(id: string): string | undefined {
    return this.#known.get(id)?.revision;
  }

  /** Whether the draft `id` is stored as this tab knows it, so no other tab changed anything of it. */
  holdsAsKnown(id: string): boolean {
    const known = this.#known.get(id);
    return readEntries(this.#key)?.some(({ draft }) => draft.id === id && draft.text === known?.text && draft.attemptId === known.attemptId) ?? false;
  }

  /** The drafts, by id, whose mark is yet to be stored here, of those in `left`, which were sent or removed here. */
  unmarked(left: Pick<ReadonlyMap<string, DepartedDraft>, "keys">, cancelled: ReadonlySet<string> = new Set()): string[] {
    const pending = [...this.#unmarked.values()].map(({ id }) => id);
    return [...new Set([...pending, ...[...left.keys()].filter((id) => !cancelled.has(id) && this.#known.has(id))])];
  }

  /** The draft `id` is gone and leaves the tray: should another tab store it here again, it is not this tab's to remove. */
  forget(id: string): void {
    this.#known.delete(id);
  }

  /** Evidence removed here was taken off the drafts `ids` in the list `key`: what this tab knows of them follows. */
  tookEvidence(key: string, ids: readonly string[]): void {
    if (key !== this.#key) return;
    for (const id of ids) {
      const known = this.#known.get(id);
      if (known) this.#known.set(id, { ...known, attemptId: attemptWithoutEvidence(known.attemptId) });
    }
  }

  /**
   * Stores `drafts`, the tab's whole tray in order, and drops the ones that have left it. A text another tab stored that
   * this tab has not seen is left as it is, for `sync` and `takeConflicts` to settle, and evidence another tab removed
   * stays removed. So does evidence removed here, from the drafts in `withdrawn`, by id: one of them may have left the tray
   * since, and stay stored for another tab's text. One in `cancelled`, by id, left as the edit it was kept for was
   * cancelled: it stays stored when another tab changed anything of it, even only its evidence. One in `gone`, by id, is
   * still in the tray but was sent or removed by another tab: it counts as stored here before, and is not stored again. One
   * in `left`, by id, was sent or removed here: it leaves a mark, also next to another tab's later text of it, which stays
   * stored and is not what the mark is about. So do the revisions edits here replaced, but for those in `elsewhere`. Any
   * other that is not in the tray any more moved to another project. Until the mark is stored, it is one of
   * {@link DraftStore.unmarked}.
   *
   * A draft that is too old to be restored stays stored too when its text is unchanged, or this tab would take its own save
   * for a removal by another, or when its stored text is one this tab has not seen; it goes when what is new needs the room.
   * Only an edit of its text starts its time again. Whether all of `drafts` was stored, apart from those.
   */
  save(drafts: readonly StoredDraft[], {
    withdrawn = new Set(), cancelled = new Set(), gone = new Set(), left = new Map(),
    elsewhere = new Set(), retryMoveCleanup = false,
  }: TrayChanges = {}): boolean {
    const now = Date.now();
    const tray = new Map(drafts.map((draft) => [draft.id, draft]));
    const changed = (draft: StoredDraft) => this.#known.get(draft.id)?.json !== JSON.stringify(draft);
    /** The drafts that were too old and have a new text here: stored as new ones, so their time starts again. */
    const renewed = new Set<string>();
    const list = readList(this.#key, true);
    const stored = list?.entries.filter((entry) => {
      const draft = tray.get(entry.draft.id);
      if (!isAged(entry.createdAt, now)) return true;
      if (draft && draft.text !== this.#known.get(draft.id)?.text && !this.#overtaken(entry, draft)) renewed.add(draft.id);
      return draft !== undefined && !renewed.has(draft.id);
    }) ?? null;
    if (stored === null && drafts.length === 0) {
      // Nothing is stored, so there is nothing to mark. Not when that cannot be told: the marks wait.
      if (isMissing(this.#key)) {
        for (const id of left.keys()) this.#known.delete(id);
        this.#unmarked.clear();
      }
      return true;
    }
    /** Whether another tab changed a draft that left this tray: its text, or, for a cancelled one, anything. */
    const isTheirs = ({ draft }: Entry) => {
      const { id, text, attemptId } = draft;
      const known = this.#known.get(id);
      // One that is gone from the tray's list, and is still in a list the tray left, was moved back there.
      if (known?.text !== text || gone.has(id)) return true;
      if (cancelled.has(id)) return known.attemptId !== attemptId;
      const departed = left.get(id);
      const revision = revisionOf(draft);
      // A retry can only drop the source revision that the move left behind.
      if (retryMoveCleanup && revision !== known.revision) return true;
      return departed?.sent === true && revision !== revisionOf(departed) && !departed.storedAs?.includes(revision);
    };
    // A draft that left this tray goes, unless another tab edited it since: that edit was not what this tab sent.
    const kept = (stored ?? []).filter((entry) => tray.has(entry.draft.id) || isTheirs(entry));
    /** The drafts that were sent or removed here and are not marked yet. */
    const marking = [...left.values()].filter(({ id }) => this.#known.has(id) && !tray.has(id) && !cancelled.has(id));
    const marks = new Map(list?.marks);
    for (const draft of [...marking, ...this.#unmarked.values()]) {
      addMark(marks, markOf(draft, now));
      for (const revision of draft.superseded ?? []) {
        if (!elsewhere.has(markKey(draft.id, revision))) addMark(marks, { id: draft.id, revision, goneAt: now });
      }
    }
    const off = (entry: Entry) => (withdrawn.has(entry.draft.id) ? { ...entry, draft: evidenceOff(entry.draft) } : entry);
    const keptIds = new Set(kept.map(({ draft }) => draft.id));
    const overtaken = new Set<string>();
    const next = [
      ...kept.map((entry) => {
        const draft = tray.get(entry.draft.id);
        if (!draft || !changed(draft)) return off(entry);
        if (!this.#overtaken(entry, draft)) return {
          ...entry, draft: withoutRemovedEvidence(draft, entry.draft),
        };
        overtaken.add(draft.id);
        return { ...entry, draft: withoutRemovedEvidence(entry.draft, draft) };
      }),
      // A draft whose text was stored and no longer is left through another tab. With no stored list at all, the page's
      // storage was cleared, and the tray is stored again.
      ...drafts.filter(({ id, text }) => !keptIds.has(id) && !gone.has(id) && (stored === null || renewed.has(id) || this.#known.get(id)?.text !== text))
        .map((draft) => ({ draft, createdAt: now })),
    ];
    const fresh = next.filter(({ createdAt }) => !isAged(createdAt, now));
    const fitLive = () => {
      const trimmed = new Map(marks);
      const oldest = [...(list?.marks ?? [])].sort(([, a], [, b]) => a.goneAt - b.goneAt);
      return oldest.some(([key, mark]) => {
        if (marks.get(key) !== mark) return false; // A new or refreshed mark still needs to be stored.
        trimmed.delete(key);
        return writeList(this.#key, fresh, trimmed);
      });
    };
    let saved = writeList(this.#key, next, marks) || (fresh.length < next.length && writeList(this.#key, fresh, marks)) ||
      (fresh.some(({ draft }) => tray.has(draft.id) && changed(draft)) && fitLive());
    let withoutHistory: Entry[] | undefined;
    if (!saved && fresh.some(({ draft: { id, text } }) => tray.get(id)?.text === text && this.#known.get(id)?.text !== text)) {
      const live = fresh.map(({ draft, createdAt }) => ({ draft: { ...draft, superseded: undefined }, createdAt }));
      const saveText = () => writeList(this.#key, live, new Map());
      saved = saveText();
      if (!saved) {
        const reclaimed = draftKeys().filter((key) => key !== this.#key).map((key) => [key, dropStoredHistory(key)] as const);
        saved = saveText();
        if (!saved) for (const [key, raw] of reclaimed) {
          if (raw !== undefined) try { localStorage.setItem(key, raw); } catch { /* Keep the slim list if restoring it fails. */ }
        }
      }
      if (saved) withoutHistory = live;
    }
    if (saved) {
      const times = new Map((withoutHistory ?? next).map((entry) => [entry.draft.id, entry]));
      const before = this.#known;
      this.#known = new Map();
      if (withoutHistory) for (const draft of marking) this.#unmarked.set(markKey(draft.id, revisionOf(draft)), draft);
      else this.#unmarked.clear();
      for (const draft of drafts) {
        if (overtaken.has(draft.id)) {
          const last = before.get(draft.id);
          if (last) this.#known.set(draft.id, last);
          continue;
        }
        const createdAt = times.get(draft.id)?.createdAt ?? before.get(draft.id)?.createdAt ?? now;
        const written = withoutHistory ? times.get(draft.id)?.draft ?? draft : draft;
        // One the protocol refuses is not read back, which must not look as if another tab had removed it.
        if (parseEntry({ ...written, createdAt }, createdAt)) this.#remember({ draft: written, createdAt });
      }
      return overtaken.size === 0;
    }
    // No room for what is new: evidence removed here still goes, and so do the drafts that left the tray.
    const without = kept.map(off).map((entry) => ({ ...entry, draft: withoutRemovedEvidence(entry.draft, tray.get(entry.draft.id) ?? entry.draft) }));
    if (list === null) return false;
    if (writeList(this.#key, without, marks) || writeList(this.#key, kept, marks)) {
      for (const { id } of marking) this.#known.delete(id);
      for (const id of cancelled) if (!keptIds.has(id)) this.#known.delete(id);
      this.#unmarked.clear();
    } else writeList(this.#key, kept, list.marks); // Not even for the marks, which wait.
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
