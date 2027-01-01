import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants, statSync, type BigIntStats, type Dirent } from "node:fs";
import { mkdir, open, readdir, readFile, rm, stat } from "node:fs/promises";
import { join, sep } from "node:path";
import { crc32 } from "node:zlib";
import {
  acknowledgeRequestSchema,
  assertSafeId,
  attachmentFileName,
  eventDeliverySchema,
  eventKeySchema,
  feedbackDelivery,
  feedbackDraftSchema,
  feedbackEventKey,
  feedbackListQuerySchema,
  feedbackSchema,
  feedbackStatusSchema,
  InvalidMessageError,
  isSafeId,
  iterbarLayout,
  handledInBar,
  markDeliveredRequestSchema,
  MAX_ATTACHMENT_BYTES,
  parseMessage,
  parseMessageJson,
  replyEventKey,
  replySchema,
  SCHEMA_VERSION,
  type AttachmentRef,
  type EventDelivery,
  type AcknowledgeEvent,
  type EventRef,
  type EvidenceAttachment,
  type Feedback,
  type FeedbackDraft,
  type FeedbackListQuery,
  type FeedbackStatus,
  type ReplyAuthor,
  type IterbarPaths,
  type ScreenshotAttachment,
  upgradeMessage,
} from "@iterbar/core";
import {
  attachmentPath,
  attachmentsDirectoryPath,
  feedbackDirectoryPath,
  feedbackRecordPath,
  iterbarPaths,
} from "@iterbar/core/node";
import { errnoCode, IterbarStoreError } from "./errors.js";
import { assertLinkedInside, assertNotLinked, CONTROL_RUNS_FILE, createFileAtomic, isLinked, renameDirectory, replaceFileAtomic, syncDirectory, writeFileAtomic, writeNewFile } from "./files.js";
import { formatId, formatTimestamp, StoreClock } from "./ids.js";
import { acquireStoreLock, type StoreLockHandle } from "./lock.js";

/** The bytes of the files sent with a new feedback item. */
export interface FeedbackFiles {
  /** A PNG image. Requires `screenshotUnavailableReason: null` in the draft. */
  readonly screenshot?: Uint8Array | null;
  /** UTF-8 JSON. Required exactly when the draft has an `evidenceWindow`. */
  readonly evidence?: Uint8Array | null;
}

export interface CreateOptions {
  readonly announce?: (feedback: Feedback) => void;
}

/** One event's stored delivery state after a delivery or acknowledgement mark. */
export interface MarkedEvent {
  readonly feedbackId: string;
  readonly key: string;
  readonly delivery: EventDelivery;
}

export interface DeliveryMarkOptions {
  readonly announce?: (feedback: Feedback) => void;
}

/** A new reply: the `POST /feedback/:feedbackId/replies` body without `schemaVersion`. */
export interface ReplyInput {
  readonly author: ReplyAuthor;
  readonly text: string;
}

/**
 * A record as read: the feedback, and the JSON object it was parsed from, which also holds any fields this
 * variant does not know (additive v1 fields from a newer writer), so that rewriting the record keeps them.
 */
interface StoredRecord {
  readonly feedback: Feedback;
  readonly json: Record<string, unknown>;
}

/** An attachment's stored reference and its verified contents. */
export interface AttachmentContent {
  readonly attachment: AttachmentRef;
  readonly data: Buffer;
}

export interface OpenFeedbackStoreOptions {
  /** Wall clock in epoch milliseconds; defaults to `Date.now`. */
  readonly now?: () => number;
  /**
   * @internal Test seam: runs after a new item's attachments are on disk and before its record is written.
   */
  readonly afterAttachmentsWritten?: (feedbackId: string) => Promise<void> | void;
  /** @internal Test seam: runs right after a new item's folder is made, before anything is written in it. */
  readonly afterDirectoryCreated?: (feedbackId: string) => Promise<void> | void;
  readonly beforePublish?: (feedbackId: string) => Promise<void> | void;
}

/** Feedback, replies, status changes and attachments under a project's `.iterbar/`, owned by this process. */
export interface FeedbackStore {
  readonly paths: IterbarPaths;
  /** Items matching every given filter, oldest first. `since` keeps items with `updatedAt >= since`. */
  list(query?: FeedbackListQuery): Promise<Feedback[]>;
  /** One item; throws `not_found` when it does not exist. */
  get(feedbackId: string): Promise<Feedback>;
  /** References to an item's attachments: the screenshot, then the evidence. */
  attachments(feedbackId: string): Promise<AttachmentRef[]>;
  /** An attachment's contents, checked against the size and SHA-256 in its record. */
  readAttachment(feedbackId: string, attachmentId: string): Promise<AttachmentContent>;
  /** Stores a new `open` item with its attachments. */
  /**
   * Stores a new item. `options.announce` is called once per item, inside the write, once the item is visible in the
   * store (even if the write then fails to flush it), or else by the first resend of its attempt that finds it.
   */
  create(draft: FeedbackDraft, files?: FeedbackFiles, options?: CreateOptions): Promise<Feedback>;
  /** Appends a reply. */
  reply(feedbackId: string, input: ReplyInput): Promise<Feedback>;
  /**
   * Changes an item's status; setting the current status changes nothing. With `expected`, only while the item still
   * has that status, checked in the same write: otherwise it throws `status_changed` and changes nothing, so a status
   * the user set meanwhile (an archive, say) is never overwritten by a claim made from an older read.
   *
   * With `options.keepDelivery`, a change to an item without a delivery record also stores its delivery state from
   * before the change, so a user reply no agent has read stays pending when the item is set to `done`. Both are in one
   * write: the record holds both or neither. As with every write of the store, when only the last flush, of the item's
   * folder, fails, the call throws although the change may be stored. Where a platform or file system cannot flush
   * folders, the change is as durable as every other write.
   *
   * Setting a `done`, `resolved` or `archived` item to `open` reopens it: its original event is pending again, and its
   * replies keep their stored acknowledgement. An item without a delivery record gets none, so all its events are pending.
   */
  setStatus(
    feedbackId: string,
    status: FeedbackStatus,
    expected?: FeedbackStatus,
    options?: { readonly keepDelivery?: boolean | undefined },
  ): Promise<Feedback>;
  /**
   * Hands an item to the bar's own agent (`barAgent`, with the time), or takes it back; one already as asked is
   * returned unchanged.
   */
  setBarAgent(feedbackId: string, on: boolean): Promise<Feedback>;
  /**
   * Records that batch `batchId` holds `size` comments: on each of its stored comments that carries a size, in the write
   * queue. Resolves with every comment of the batch that carries a size, now `size`: one already at that size (a retry
   * after a write whose flush failed, say) is flushed again and announced too. Throws `not_found` when the store holds
   * no comment of the batch, and `batch_changed` when it holds more than `size` (a comment that arrived since the
   * size was worked out). `options.announce` is called for each comment as soon as it is written, so one changed
   * before a later write fails is still announced.
   */
  setBatchSize(batchId: string, size: number, options?: { readonly announce?: (feedback: Feedback) => void }): Promise<Feedback[]>;
  /**
   * Marks events as received by `deliveredTo`, through the single write queue. Keeps each event's first `deliveredAt`
   * and records `deliveredTo` as the last agent to receive it. Skips events whose item or event does not exist.
   * `options.announce` is called once a change is visible (even if flushing it fails), or on retry if the first
   * attempt could not announce it.
   */
  markDelivered(
    events: readonly EventRef[],
    deliveredTo: ReplyAuthor["name"],
    options?: DeliveryMarkOptions,
  ): Promise<MarkedEvent[]>;
  /**
   * Marks events as acknowledged, for all agents, through the single write queue. Keeps each event's first
   * `acknowledgedAt`, persisting a legacy handled item's implied acknowledgement when confirmed. Skips events whose
   * item or event does not exist. `options.announce` is called once a change is visible (even if flushing it fails),
   * or on retry if the first attempt could not announce it. An item's original event that names a `seenStatus` stays
   * pending, and is left out of the result, when the item has another status by then.
   */
  acknowledge(events: readonly AcknowledgeEvent[], options?: DeliveryMarkOptions): Promise<MarkedEvent[]>;
  /** Deletes an item and its attachments; throws `not_found` when it does not exist. */
  delete(feedbackId: string): Promise<void>;
  /**
   * Deletes every item with its attachments, one at a time. Resolves with the ids deleted and those that could not be
   * (an unreadable record, a failed write), so every delete that happened can be announced.
   */
  deleteAll(): Promise<{ deleted: string[]; failed: string[]; leftover: string[] }>;
  /** Waits for pending writes, then releases the lock. Idempotent. */
  close(): Promise<void>;
  /**
   * Throws `lock_lost` unless this process still holds the store lock, `store_closed` once the store is closed, and
   * `corrupt_store` when a store folder or the run log is a refused link.
   */
  assertHeld(): Promise<void>;
}

/** The name a new item's private folder in the feedback folder starts with, until it is renamed to the item's id. */
const STAGING_PREFIX = ".new-";
/** Errors of a write whose private folder is gone, or whose id is taken, as when the feedback folder was replaced. */
const STAGING_LOST = new Set(["ENOENT", "EEXIST", "ENOTEMPTY", "ENOTDIR"]);
/** How many draft attempts the store remembers, to file a resent draft once. */
const MAX_REMEMBERED_ATTEMPTS = 1000;

function batchChanged(feedbackId: string, batchId: string): IterbarStoreError {
  return new IterbarStoreError(
    "batch_changed",
    `Batch ${batchId} cannot continue here: its comment ${feedbackId} is not in this feedback store, which was cleared or replaced`,
  );
}

/** The file's identity, `null` when it does not exist, or `undefined` when it can't be told. */
async function statOrNull(path: string): Promise<BigIntStats | null | undefined> {
  return stat(path, { bigint: true }).catch((error: unknown) => (errnoCode(error) === "ENOENT" ? null : undefined));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Keeps well-formed unrelated entries that the reader hid before the first delivery write. */
function initialDelivery(raw: unknown, delivery: Record<string, EventDelivery>): Record<string, unknown> {
  if (!isRecord(raw)) return { ...delivery };
  const unrelated = Object.entries(raw).filter(([key, entry]) => (
    eventKeySchema.safeParse(key).success && eventDeliverySchema.safeParse(entry).success
  ));
  return { ...Object.fromEntries(unrelated), ...delivery };
}

function sameFile(a: BigIntStats, b: BigIntStats | null | undefined): boolean {
  return b !== null && b !== undefined && a.dev === b.dev && a.ino === b.ino;
}

const PNG_SIGNATURE = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);

/**
 * The project root may be reached through a link. Links at `.iterbar/` or its run log must resolve inside the project.
 * The tmp and feedback folders must be real directories.
 */
async function assertStorePaths(paths: IterbarPaths): Promise<void> {
  await assertStoreOwner(paths);
  await assertLinkedInside(paths.projectRoot, paths.directory);
  await assertNotLinked(paths.tmpDirectory, paths.feedbackDirectory);
  await assertLinkedInside(paths.projectRoot, join(paths.directory, CONTROL_RUNS_FILE), { allowMissingTarget: true });
}

const DIRECTORY_MODE = process.platform === "win32" ? 0o777 : 0o700;

function assertDirectoryOwner(path: string, uid: number): void {
  if (uid !== process.geteuid?.()) {
    throw new IterbarStoreError("corrupt_store", `${path} belongs to another account. Use a folder you own.`);
  }
}

async function assertStoreOwner(paths: IterbarPaths): Promise<void> {
  if (process.platform === "win32") return;
  for (const path of [paths.directory, paths.tmpDirectory, paths.feedbackDirectory]) {
    try {
      const entry = statSync(path, { throwIfNoEntry: false });
      if (entry?.isDirectory()) assertDirectoryOwner(path, entry.uid);
    } catch (error) {
      const code = errnoCode(error);
      if (code === "EACCES" && path !== paths.directory) await assertNotLinked(path);
      // Let the existing setup report invalid paths and links.
      if (code !== "ELOOP" && code !== "ENOTDIR") throw error;
    }
  }
}

/** Closes a store directory without following a link or restoring write access. */
async function makePrivate(path: string): Promise<void> {
  if (process.platform === "win32") return;
  const handle = await open(path, constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const { mode, uid } = await handle.stat();
    assertDirectoryOwner(path, uid);
    await handle.chmod(mode & DIRECTORY_MODE);
    if (process.platform === "darwin") {
      execFileSync("/bin/chmod", ["-N", "/dev/fd/3"], { stdio: ["ignore", "ignore", "pipe", handle.fd] });
    }
  } finally {
    await handle.close();
  }
}

/** Makes the folder `path` unless it exists; `assertAllowed` refuses one that is there but may not be used. */
async function ensureDirectory(path: string, assertAllowed: (path: string) => Promise<void> = assertNotLinked): Promise<void> {
  try {
    await mkdir(path, DIRECTORY_MODE);
  } catch (error) {
    if (errnoCode(error) !== "EEXIST") throw error;
    await assertAllowed(path);
    // The outer .iterbar may be a user-provided directory or link.
    if (assertAllowed !== assertNotLinked) return;
  }
  await makePrivate(path);
}

/** Creates `.iterbar/.gitignore` (`*`) unless it exists; an existing file is left as the user keeps it. */
async function ensureGitignore(paths: IterbarPaths): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await createFileAtomic(paths.tmpDirectory, paths.gitignoreFile, iterbarLayout.gitignoreContents);
      return;
    } catch (error) {
      // ENOENT: the store's owner swept `tmp/` while the temporary file was in it.
      if (errnoCode(error) !== "ENOENT" || attempt >= 3) throw error;
    }
  }
}

/** Whether `path` is a directory (empty or not); `false` when it does not exist. */
async function directoryExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return false;
    throw error;
  }
}

async function listDirectory(path: string): Promise<Dirent[]> {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return [];
    throw error;
  }
}

function referencedAttachments(feedback: Feedback): AttachmentRef[] {
  return [feedback.screenshot, feedback.evidence?.attachment].filter((ref): ref is AttachmentRef => Boolean(ref));
}

function sha256(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * A private copy of an attachment, checked for size. The copy is what is validated, hashed and written: the
 * caller keeps its buffer and may change it while the write waits for earlier ones.
 */
function checkAttachmentBytes(name: string, data: unknown): Buffer {
  if (!(data instanceof Uint8Array)) throw new IterbarStoreError("invalid_request", `${name} must be a Uint8Array`);
  const tooLarge = (byteLength: number) =>
    new IterbarStoreError("payload_too_large", `${name} is ${byteLength} bytes; the limit is ${MAX_ATTACHMENT_BYTES}`);
  if (data.byteLength > MAX_ATTACHMENT_BYTES) throw tooLarge(data.byteLength);
  const bytes = Buffer.from(data);
  if (bytes.byteLength === 0) throw new IterbarStoreError("invalid_request", `${name} is empty`);
  if (bytes.byteLength > MAX_ATTACHMENT_BYTES) throw tooLarge(bytes.byteLength);
  return bytes;
}

interface PngChunk {
  readonly type: string;
  readonly data: Buffer;
  /** The offset just past the chunk's CRC. */
  readonly end: number;
}

/** The chunk at `offset` of `bytes`, or `null` when it does not fit in `bytes` or its CRC does not match. */
function pngChunkAt(bytes: Buffer, offset: number): PngChunk | null {
  if (offset + 12 > bytes.byteLength) return null;
  const length = bytes.readUInt32BE(offset);
  const end = offset + 12 + length;
  if (length > 0x7fffffff || end > bytes.byteLength) return null;
  if (bytes.readUInt32BE(end - 4) !== crc32(bytes.subarray(offset + 4, end - 4))) return null;
  return { type: bytes.toString("latin1", offset + 4, offset + 8), data: bytes.subarray(offset + 8, end - 4), end };
}

/** A 13-byte IHDR of a non-empty image. */
function isPngHeader(chunk: PngChunk): boolean {
  return chunk.type === "IHDR" && chunk.data.byteLength === 13 && chunk.data.readUInt32BE(0) !== 0
    && chunk.data.readUInt32BE(4) !== 0;
}

/**
 * True when `bytes` is a structurally complete PNG: the signature, then chunks whose lengths fit and whose
 * CRCs match, starting with a 13-byte IHDR of a non-empty image (the only IHDR), with at least one IDAT, and
 * ending with an empty IEND exactly at the end of the data. The image data itself is not decoded.
 */
function isPng(bytes: Buffer): boolean {
  if (bytes.byteLength < PNG_SIGNATURE.length || PNG_SIGNATURE.some((byte, index) => bytes[index] !== byte)) return false;
  const header = pngChunkAt(bytes, PNG_SIGNATURE.length);
  if (header === null || !isPngHeader(header)) return false;
  let sawData = false;
  for (let chunk = pngChunkAt(bytes, header.end); chunk !== null; chunk = pngChunkAt(bytes, chunk.end)) {
    if (chunk.type === "IHDR") return false;
    if (chunk.type === "IEND") return chunk.data.byteLength === 0 && sawData && chunk.end === bytes.byteLength;
    sawData ||= chunk.type === "IDAT";
  }
  return false;
}

function checkScreenshot(data: unknown): Buffer {
  const bytes = checkAttachmentBytes("screenshot", data);
  if (!isPng(bytes)) throw new IterbarStoreError("invalid_request", "screenshot is not a complete PNG image");
  return bytes;
}

function checkEvidence(data: unknown): Buffer {
  const bytes = checkAttachmentBytes("evidence", data);
  try {
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new IterbarStoreError("invalid_request", "evidence is not UTF-8 JSON");
  }
  return bytes;
}

/** Whether `feedback` passes every filter of a list query; `since` is the parsed `since` time. */
function matchesListQuery(feedback: Feedback, filter: FeedbackListQuery, since: number | undefined): boolean {
  return (filter.status === undefined || feedback.status === filter.status)
    && (filter.kind === undefined || feedback.kind === filter.kind)
    && (filter.batchId === undefined || feedback.batchId === filter.batchId)
    && (since === undefined || Date.parse(feedback.updatedAt) >= since);
}

class FileFeedbackStore implements FeedbackStore {
  readonly paths: IterbarPaths;
  readonly #lock: StoreLockHandle;
  readonly #clock: StoreClock;
  readonly #afterAttachmentsWritten: OpenFeedbackStoreOptions["afterAttachmentsWritten"];
  readonly #afterDirectoryCreated: OpenFeedbackStoreOptions["afterDirectoryCreated"];
  readonly #beforePublish: OpenFeedbackStoreOptions["beforePublish"];
  /** The item each recent draft attempt was stored as, oldest first. */
  /**
   * Draft attempts this store wrote. An `unresolved` one was taken back out of the feedback folder, but the take-back
   * was not flushed, so a crash could still bring it back: a resend fails until a flush settles it.
   */
  readonly #attempts = new Map<string, { readonly id: string; readonly createdAt: string; readonly folder: BigIntStats; announced: boolean; unresolved?: boolean }>();
  #writes: Promise<unknown> = Promise.resolve();
  #closed = false;
  /** Private folders of failed writes that Delete all removed but could not flush yet. */
  #unflushedStaging: string[] = [];
  /**
   * Items whose visible record this store has flushed to disk. Any other item, such as every item after a restart, may
   * hold a rewrite an earlier attempt did not flush, so its directory is synced before a mark on it is confirmed.
   */
  readonly #flushedRecords = new Set<string>();
  /**
   * Whether an item was put into the feedback folder since this store last flushed that folder, so a power loss could
   * still drop it, marks included. Opening the store flushes the folder, so this starts out false.
   */
  #feedbackDirectoryUnflushed = false;
  /** Items whose latest delivery rewrite is visible on disk, but has not been announced yet. */
  readonly #pendingDeliveryAnnounce = new Set<string>();
  #closing: Promise<void> | undefined;

  constructor(paths: IterbarPaths, lock: StoreLockHandle, clock: StoreClock, options: OpenFeedbackStoreOptions) {
    this.paths = paths;
    this.#lock = lock;
    this.#clock = clock;
    this.#afterAttachmentsWritten = options.afterAttachmentsWritten;
    this.#afterDirectoryCreated = options.afterDirectoryCreated;
    this.#beforePublish = options.beforePublish;
  }

  get #root(): string {
    return this.paths.projectRoot;
  }

  #assertOpen(): void {
    if (this.#closed) throw new IterbarStoreError("store_closed", "The feedback store is closed");
  }

  async assertHeld(): Promise<void> {
    this.#assertOpen();
    await assertStorePaths(this.paths);
    await this.#lock.assertHeld();
  }

  /** Runs `write` after every earlier write, with the store paths checked and while this process holds the lock. */
  #exclusive<T>(write: () => Promise<T>): Promise<T> {
    this.#assertOpen();
    const run = this.#writes.then(async () => {
      await assertStorePaths(this.paths);
      await this.#lock.assertHeld();
      return write();
    });
    this.#writes = run.catch(() => undefined);
    return run;
  }

  /** Reads a record; `null` when its directory or `feedback.json` does not exist (yet). */
  async #read(feedbackId: string): Promise<StoredRecord | null> {
    await assertStoreOwner(this.paths);
    const path = feedbackRecordPath(this.#root, feedbackId);
    await assertNotLinked(this.paths.feedbackDirectory, feedbackDirectoryPath(this.#root, feedbackId));
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      if (errnoCode(error) === "ENOENT") return null;
      throw error;
    }
    let feedback: Feedback;
    let json: Record<string, unknown>;
    try {
      feedback = parseMessageJson(feedbackSchema, text, "feedback");
      // A valid record is a JSON object. A version 1 record is upgraded here too, so a write (a reply, a status) saves
      // it as version 2, unknown fields kept.
      json = upgradeMessage(JSON.parse(text), feedbackSchema) as Record<string, unknown>;
    } catch (error) {
      if (error instanceof InvalidMessageError) {
        throw new IterbarStoreError("corrupt_store", `${path} is not a valid feedback record: ${error.message}`, { cause: error });
      }
      throw error;
    }
    if (feedback.id !== feedbackId) {
      throw new IterbarStoreError("corrupt_store", `${path} holds feedback ${JSON.stringify(feedback.id)}`);
    }
    return { feedback, json };
  }

  async #require(feedbackId: string): Promise<StoredRecord> {
    const record = await this.#read(feedbackId);
    if (!record) throw new IterbarStoreError("not_found", `Feedback ${feedbackId} does not exist`);
    return record;
  }

  /** Flushes the feedback folder, which holds the items' names. Runs in the write queue, as publishing an item does. */
  async #syncFeedbackDirectory(): Promise<void> {
    await syncDirectory(this.paths.feedbackDirectory);
    this.#feedbackDirectoryUnflushed = false;
  }

  async #writeRecord(id: string, record: object): Promise<void> {
    this.#flushedRecords.delete(id);
    await writeFileAtomic(this.paths.tmpDirectory, feedbackRecordPath(this.#root, id), `${JSON.stringify(record, null, 2)}\n`);
    this.#flushedRecords.add(id);
  }

  /**
   * Rewrites a record with `changes` applied to the JSON it was read from, so fields this version does not
   * know, at any depth, are kept. Returns the changed feedback as this version reads it.
   */
  async #update(current: StoredRecord, changes: Partial<Record<keyof Feedback, unknown>>): Promise<Feedback> {
    const json = { ...current.json, ...changes };
    const feedback = parseMessage(feedbackSchema, json, "feedback");
    await this.#writeRecord(feedback.id, json);
    return feedback;
  }

  async list(query: FeedbackListQuery = {}): Promise<Feedback[]> {
    this.#assertOpen();
    const filter = parseMessage(feedbackListQuerySchema, query, "feedback list query");
    // A batch is listed to learn whether a comment sent without an answer was stored: a write still queued must land
    // (or fail) first, or the answer could be "not stored" for a comment about to be.
    if (filter.batchId !== undefined) await this.#writes;
    const since = filter.since === undefined ? undefined : Date.parse(filter.since);
    const items: Feedback[] = [];
    await assertStoreOwner(this.paths);
    await assertNotLinked(this.paths.feedbackDirectory);
    for (const entry of await listDirectory(this.paths.feedbackDirectory)) {
      if (!entry.isDirectory() || !isSafeId(entry.name)) continue;
      const feedback = (await this.#read(entry.name))?.feedback;
      if (feedback && matchesListQuery(feedback, filter, since)) items.push(feedback);
    }
    return items.sort((left, right) =>
      Date.parse(left.createdAt) - Date.parse(right.createdAt) || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  }

  async get(feedbackId: string): Promise<Feedback> {
    this.#assertOpen();
    return (await this.#require(feedbackId)).feedback;
  }

  async attachments(feedbackId: string): Promise<AttachmentRef[]> {
    this.#assertOpen();
    return referencedAttachments((await this.#require(feedbackId)).feedback);
  }

  async readAttachment(feedbackId: string, attachmentId: string): Promise<AttachmentContent> {
    this.#assertOpen();
    const attachment = referencedAttachments((await this.#require(feedbackId)).feedback).find((ref) => ref.id === attachmentId);
    if (!attachment) {
      throw new IterbarStoreError("not_found", `Feedback ${feedbackId} has no attachment ${attachmentId}`);
    }
    const path = attachmentPath(this.#root, feedbackId, attachment);
    await assertNotLinked(attachmentsDirectoryPath(this.#root, feedbackId), path);
    let data: Buffer;
    try {
      data = await readFile(path);
    } catch (error) {
      if (errnoCode(error) === "ENOENT") {
        // Deleted meanwhile (the read does not wait for writes): the item is gone, not the store broken.
        if (!(await this.#read(feedbackId))) throw new IterbarStoreError("not_found", `Feedback ${feedbackId} does not exist`, { cause: error });
        throw new IterbarStoreError("corrupt_store", `${path} is missing`, { cause: error });
      }
      throw error;
    }
    if (data.byteLength !== attachment.byteLength || sha256(data) !== attachment.sha256) {
      throw new IterbarStoreError("corrupt_store", `${path} does not match its recorded size and SHA-256`);
    }
    return { attachment, data };
  }

  async create(draft: FeedbackDraft, files: FeedbackFiles = {}, options: CreateOptions = {}): Promise<Feedback> {
    this.#assertOpen();
    const { evidenceWindow, batchContinues, attemptId, ...content } = parseMessage(feedbackDraftSchema, draft, "feedback draft");
    const screenshotData = files.screenshot == null ? null : checkScreenshot(files.screenshot);
    const evidenceData = files.evidence == null ? null : checkEvidence(files.evidence);
    if (screenshotData && content.screenshotUnavailableReason !== null) {
      throw new IterbarStoreError("invalid_request", "A screenshot was sent with a screenshotUnavailableReason");
    }
    if ((evidenceData === null) !== (evidenceWindow === null)) {
      throw new IterbarStoreError("invalid_request", "evidence and evidenceWindow must be sent together");
    }

    return this.#exclusive(async () => {
      // A draft sent again while its first send was still on its way (its answer lost, and a lookup that ran before it
      // reached this queue said it was not stored) is filed once: the second send gets the first one's item.
      if (attemptId !== undefined) {
        const earlier = await this.#attempted(attemptId);
        if (earlier) {
          // Its first write may have failed to flush it; it is answered only once it is on disk, and announced (if it was
          // not yet) since it is visible.
          const flushed = await this.#syncFeedbackDirectory().then(() => null, (error: unknown) => ({ error }));
          this.#announce(attemptId, earlier, options);
          if (flushed) throw flushed.error;
          return earlier;
        }
      }
      // Checked in the write, against the feedback folder as it is now: a folder cleared, moved away or replaced since
      // the bar last looked no longer holds the record, so the draft is refused before anything is written.
      if (batchContinues !== undefined) await this.#assertBatchContinues(batchContinues, content.batchId!);
      const created = this.#clock.tick();
      const id = formatId("feedback", created);
      const timestamp = formatTimestamp(created);
      const screenshot: ScreenshotAttachment | null = screenshotData && {
        id: formatId("attachment", this.#clock.tick()),
        kind: "screenshot",
        mediaType: "image/png",
        byteLength: screenshotData.byteLength,
        sha256: sha256(screenshotData),
      };
      const evidenceAttachment: EvidenceAttachment | null = evidenceData && {
        id: formatId("attachment", this.#clock.tick()),
        kind: "evidence",
        mediaType: "application/json",
        byteLength: evidenceData.byteLength,
        sha256: sha256(evidenceData),
      };
      const feedback = parseMessage(feedbackSchema, {
        ...content,
        id,
        screenshot,
        evidence: evidenceAttachment && evidenceWindow ? { window: evidenceWindow, attachment: evidenceAttachment } : null,
        replies: [],
        status: "open",
        createdAt: timestamp,
        updatedAt: timestamp,
      }, "feedback");

      const directory = feedbackDirectoryPath(this.#root, id);
      // The item is put together in a private folder inside the feedback folder, then renamed into place in one step:
      // readers see all of it or nothing, and a crash leaves only the private folder, which the next open sweeps. Every
      // later step works through the private folder's name, which no other folder has: if the feedback folder is
      // replaced meanwhile, the replacement has no such folder, so nothing of this item can appear in it and the
      // rollback never touches what it holds.
      const staging = join(this.paths.feedbackDirectory, `${STAGING_PREFIX}${randomBytes(8).toString("hex")}`);
      let folder: BigIntStats;
      let made: BigIntStats;
      try {
        await mkdir(staging, DIRECTORY_MODE);
        // The feedback folder the private folder is in, by identity: read through the private folder itself.
        [folder, made] = await Promise.all([stat(`${staging}${sep}..`, { bigint: true }), stat(staging, { bigint: true })]);
      } catch (error) {
        // The feedback folder itself is gone: moved away or replaced under a continuation, which then reports that.
        if (batchContinues !== undefined && errnoCode(error) === "ENOENT") {
          await this.#assertBatchContinues(batchContinues, content.batchId!);
        }
        throw error;
      }
      try {
        await this.#afterDirectoryCreated?.(id);
        const attachments = join(staging, iterbarLayout.attachmentsDirectory);
        await mkdir(attachments, DIRECTORY_MODE);
        for (const [ref, data] of [[screenshot, screenshotData], [evidenceAttachment, evidenceData]] as const) {
          if (!ref || !data) continue;
          await writeNewFile(join(attachments, attachmentFileName(ref)), data);
        }
        await syncDirectory(attachments);
        await this.#afterAttachmentsWritten?.(id);
        await writeNewFile(join(staging, iterbarLayout.feedbackRecordFile), `${JSON.stringify(feedback, null, 2)}\n`);
        await syncDirectory(staging);
        // Checked once more right before the item appears. A folder replaced after this check has no private folder
        // to rename, so the rename fails rather than publish there.
        if (batchContinues !== undefined) await this.#assertBatchContinues(batchContinues, content.batchId!);
        await this.#beforePublish?.(id);
        this.#feedbackDirectoryUnflushed = true;
        await renameDirectory(staging, directory);
      } catch (error) {
        await rm(staging, { recursive: true, force: true }).catch(() => undefined);
        // A write that failed because the folder was replaced under it (the private folder is missing, or the new id is
        // already taken there) reports the replacement, not the path.
        if (batchContinues !== undefined && STAGING_LOST.has(errnoCode(error) ?? "")) {
          await this.#assertBatchContinues(batchContinues, content.batchId!);
        }
        if (["EEXIST", "ENOTEMPTY", "ENOTDIR"].includes(errnoCode(error) ?? "")) {
          throw new IterbarStoreError("corrupt_store", `${directory} already exists, so a new item cannot be written there`, { cause: error });
        }
        throw error;
      }
      // A rename looks its two names up one after the other, so a feedback folder replaced at that instant can receive
      // the item; and the batch's comment can have been removed in place since the last check. A continuation then takes
      // the item back out of the store's folder as it is now, if it is there.
      if (batchContinues !== undefined) {
        // Why the item cannot stay: the batch changed (a refusal), or a check that could not be made (which proves
        // neither, so the write fails without refusing).
        const now = await statOrNull(this.paths.feedbackDirectory);
        const problem: unknown = now === undefined
          ? new Error(`The feedback folder could not be checked after ${id} was written`)
          : !sameFile(folder, now)
            ? batchChanged(batchContinues, content.batchId!)
            : await this.#assertBatchContinues(batchContinues, content.batchId!).then(() => null, (error: unknown) => error);
        if (problem !== null) {
          const taken = await this.#takeBack(directory, made);
          if (taken === "out") throw problem;
          // Still in place, or out but not yet durably: the write is not refused, but neither confirmed. A resend of the
          // attempt gets this item, or, while the take-back is not flushed, fails rather than file it a second time.
          if (attemptId !== undefined) this.#rememberAttempt(attemptId, feedback, made, taken === "unflushed");
          // Still visible: announced, as the bar may find it by a lookup and never resend it. A failed announcement
          // leaves it for the resend to announce, and the take-back's failure is what the write reports.
          if (taken === "in" && sameFile(made, await statOrNull(directory))) {
            try {
              this.#announce(attemptId, feedback, options);
            } catch {
              // Reported below.
            }
          }
          throw new Error(`Batch ${content.batchId} could not be confirmed while ${id} was written, and ${id} could not be taken back out`, { cause: problem });
        }
      }
      // Published, and the store files any resend of this attempt as this item from now on. A failed flush leaves it in
      // place: complete, and either kept or gone after a crash, never partial. The write fails, so the caller checks the
      // store rather than assume either.
      if (attemptId !== undefined) this.#rememberAttempt(attemptId, feedback, made);
      // Announced once it is visible, even if the flush then fails: the bar may find it by a lookup and never resend it.
      const flushed = await this.#syncFeedbackDirectory().then(() => null, (error: unknown) => ({ error }));
      this.#announce(attemptId, feedback, options);
      if (flushed) throw flushed.error;
      return feedback;
    });
  }

  /**
   * Removes a just-published item at `directory` that this write made (`made`), moving it aside first and checking it
   * is still that folder before removing it, so another store's item at the same path is never touched. Returns `out`
   * when the item is out of the store's folder for good, `unflushed` when it was moved out but the move could not be
   * flushed (a crash could bring it back), and `in` when it may still be published there.
   */
  async #takeBack(directory: string, made: BigIntStats): Promise<"out" | "unflushed" | "in"> {
    // Not there (it landed in a folder that is no longer the store's), or another item is: nothing of it to take back. A
    // check that fails proves neither.
    const there = await statOrNull(directory);
    if (there === undefined) return "in";
    if (!sameFile(made, there)) return "out";
    const away = join(this.paths.feedbackDirectory, `${STAGING_PREFIX}${randomBytes(8).toString("hex")}`);
    if (!(await renameDirectory(directory, away).then(() => true, () => false))) return "in";
    const moved = await statOrNull(away);
    if (moved !== undefined && sameFile(made, moved)) {
      // Unpublished once the move is on disk, which a refusal waits for; if removing it fails, the next open sweeps it.
      if (!(await this.#syncFeedbackDirectory().then(() => true, () => false))) return "unflushed";
      await removeStaging(away).catch(() => undefined);
      return "out";
    }
    // Moved, but what was moved can't be told: not durably out, so a resend waits for a flush to settle it.
    if (moved === undefined) return "unflushed";
    if (moved === null) return "in";
    // Something else was put there meanwhile: it goes back where it was, if it is still what was moved (a folder put at
    // the private name since is not moved into the item's place), and only another item going back means this one is
    // out.
    const still = await statOrNull(away);
    if (still === undefined || still === null || !sameFile(moved, still)) return "in";
    const restored = await renameDirectory(away, directory).then(() => true, () => false);
    return restored ? "out" : "in";
  }

  /**
   * The item an earlier write of draft attempt `attemptId` stored, if it is still there: the same folder and creation
   * time, so another store's item that happens to have its id (even made in the same millisecond) does not count. A missing or unreadable
   * record is no item; any other read error fails the write rather than file the draft twice.
   */
  async #attempted(attemptId: string): Promise<Feedback | null> {
    const stored = this.#attempts.get(attemptId);
    if (stored === undefined) return null;
    if (stored.unresolved) {
      // Taken back out, but not durably: filed again only once a flush makes the take-back final.
      try {
        await this.#syncFeedbackDirectory();
      } catch (error) {
        throw new Error(`An earlier send of this draft (${stored.id}) was taken back out of the store, but that could not be saved yet`, { cause: error });
      }
      this.#attempts.delete(attemptId);
      return null;
    }
    const folder = await stat(feedbackDirectoryPath(this.#root, stored.id), { bigint: true }).catch((error: unknown) => {
      if (errnoCode(error) === "ENOENT") return null;
      throw error;
    });
    if (!sameFile(stored.folder, folder)) return null;
    let record: StoredRecord | null;
    try {
      record = await this.#read(stored.id);
    } catch (error) {
      if (error instanceof IterbarStoreError && error.code === "corrupt_store") return null;
      throw error;
    }
    return record?.feedback.createdAt === stored.createdAt ? record.feedback : null;
  }

  /** Announces an item answered for the first time; an attempt's later answers are not announced again. */
  #announce(attemptId: string | undefined, feedback: Feedback, options: CreateOptions): void {
    const stored = attemptId === undefined ? undefined : this.#attempts.get(attemptId);
    if (stored?.announced || options.announce === undefined) return;
    options.announce(feedback);
    // Only once it was announced: a callback that throws leaves it for the next answer.
    if (stored) stored.announced = true;
  }

  #rememberAttempt(attemptId: string, feedback: Feedback, folder: BigIntStats, unresolved = false): void {
    this.#attempts.delete(attemptId);
    this.#attempts.set(attemptId, { id: feedback.id, createdAt: feedback.createdAt, folder, announced: false, ...(unresolved ? { unresolved } : {}) });
    // The oldest go first; an attempt is retried within moments of its first send. An unresolved take-back is kept
    // until a flush settles it, so its resend never files the draft a second time.
    // Should every older one be unresolved, the oldest of them goes: the store never forgets the attempt just made.
    if (this.#attempts.size > MAX_REMEMBERED_ATTEMPTS) {
      let evict: string | undefined;
      for (const [key, entry] of this.#attempts) {
        if (key === attemptId) continue;
        evict ??= key;
        if (entry.unresolved) continue;
        evict = key;
        break;
      }
      if (evict !== undefined) this.#attempts.delete(evict);
    }
  }

  /** Throws `batch_changed` unless the record `feedbackId` is in the store, in batch `batchId`. */
  async #assertBatchContinues(feedbackId: string, batchId: string): Promise<void> {
    let record: StoredRecord | null;
    try {
      record = await this.#read(feedbackId);
    } catch (error) {
      // An unreadable record proves nothing about the batch.
      if (error instanceof IterbarStoreError && error.code === "corrupt_store") record = null;
      else throw error;
    }
    if (record?.feedback.batchId !== batchId) throw batchChanged(feedbackId, batchId);
  }

  async reply(feedbackId: string, input: ReplyInput): Promise<Feedback> {
    this.#assertOpen();
    assertSafeId(feedbackId, "feedback id");
    return this.#exclusive(async () => {
      const current = await this.#require(feedbackId);
      const rawDelivery = current.json.delivery;
      let tick = this.#clock.tick();
      let replyId = formatId("reply", tick);
      // A new user reply must not inherit an unrelated delivery entry already using its key.
      while (input?.author?.kind === "user" && isRecord(rawDelivery) && Object.hasOwn(rawDelivery, replyEventKey(replyId))) {
        tick = this.#clock.tick();
        replyId = formatId("reply", tick);
      }
      const timestamp = formatTimestamp(tick);
      // Parsed on its own, so that only reply fields are stored, never other properties of the caller's input.
      const reply = parseMessage(
        replySchema,
        { id: replyId, author: input?.author, text: input?.text, createdAt: timestamp },
        "reply",
      );
      // The schema has checked that the stored replies are an array.
      const changes: Partial<Record<keyof Feedback, unknown>> = {
        replies: [...(current.json.replies as unknown[]), reply],
        updatedAt: timestamp,
      };
      // Adding a user reply to an item without a delivery record stores its prior delivery state first, so a later
      // status change (such as done) cannot implicitly acknowledge the new reply and a legacy handled item keeps its
      // prior events acknowledged.
      if (reply.author.kind === "user" && current.feedback.delivery === undefined) {
        changes.delivery = initialDelivery(rawDelivery, feedbackDelivery(current.feedback));
      }
      return this.#update(current, changes);
    });
  }

  async setStatus(
    feedbackId: string,
    status: FeedbackStatus,
    expected?: FeedbackStatus,
    options: { readonly keepDelivery?: boolean | undefined } = {},
  ): Promise<Feedback> {
    this.#assertOpen();
    assertSafeId(feedbackId, "feedback id");
    const next = parseMessage(feedbackStatusSchema, status, "status");
    const from = expected === undefined ? undefined : parseMessage(feedbackStatusSchema, expected, "expected status");
    return this.#exclusive(async () => {
      const current = await this.#require(feedbackId);
      if (from !== undefined && current.feedback.status !== from) {
        throw new IterbarStoreError("status_changed", `Feedback ${feedbackId} is ${current.feedback.status}, not ${from}, so its status was not changed`);
      }
      if (current.feedback.status === next) return current.feedback;
      const changes: Partial<Record<keyof Feedback, unknown>> = { status: next, updatedAt: formatTimestamp(this.#clock.tick()) };
      const previous = current.feedback.status;
      if (next === "open" && (previous === "done" || previous === "resolved" || previous === "archived")) {
        const key = feedbackEventKey(feedbackId);
        const stored = current.feedback.delivery !== undefined && isRecord(current.json.delivery) ? current.json.delivery : {};
        if (isRecord(stored[key])) {
          const reopened = { ...stored[key] };
          delete reopened.acknowledgedAt;
          changes.delivery = { ...stored, [key]: reopened };
        }
      } else if (options.keepDelivery && current.feedback.delivery === undefined) {
        changes.delivery = initialDelivery(current.json.delivery, feedbackDelivery(current.feedback));
      }
      return this.#update(current, changes);
    });
  }

  async setBarAgent(feedbackId: string, on: boolean): Promise<Feedback> {
    this.#assertOpen();
    assertSafeId(feedbackId, "feedback id");
    return this.#exclusive(async () => {
      const current = await this.#require(feedbackId);
      if (handledInBar(current.feedback) === on) return current.feedback;
      const at = formatTimestamp(this.#clock.tick());
      if (on) return this.#update(current, { barAgent: { since: at }, updatedAt: at });
      const json = Object.fromEntries(Object.entries(current.json).filter(([key]) => key !== "barAgent"));
      return this.#update({ feedback: current.feedback, json }, { updatedAt: at });
    });
  }

  async setBatchSize(batchId: string, size: number, options: { readonly announce?: (feedback: Feedback) => void } = {}): Promise<Feedback[]> {
    this.#assertOpen();
    assertSafeId(batchId, "batch id");
    if (!Number.isInteger(size) || size < 1 || size > 1000) {
      throw new IterbarStoreError("invalid_request", "A batch size is a whole number from 1 to 1000");
    }
    return this.#exclusive(async () => {
      const held: StoredRecord[] = [];
      for (const entry of await listDirectory(this.paths.feedbackDirectory)) {
        if (!entry.isDirectory() || !isSafeId(entry.name)) continue;
        const current = await this.#read(entry.name);
        if (current?.feedback.batchId === batchId) held.push(current);
      }
      if (held.length === 0) throw new IterbarStoreError("not_found", `No feedback has batchId ${batchId}`);
      // Counted as get_batch counts arrivals: copies of one comment (resent after a lost answer or an edit) share its
      // index and count once; comments without an index count each.
      const indexes = new Set(held.flatMap(({ feedback }) => (feedback.batchIndex === undefined ? [] : [feedback.batchIndex])));
      const comments = indexes.size + held.filter(({ feedback }) => feedback.batchIndex === undefined).length;
      if (comments > size) {
        throw new IterbarStoreError("batch_changed", `Batch ${batchId} holds ${comments} comments, more than ${size}`);
      }
      const sized: Feedback[] = [];
      for (const current of held) {
        if (current.feedback.batchSize === undefined) continue;
        let feedback = current.feedback;
        if (feedback.batchSize === size) await syncDirectory(feedbackDirectoryPath(this.#root, feedback.id));
        else feedback = await this.#update(current, { batchSize: size, updatedAt: formatTimestamp(this.#clock.tick()) });
        sized.push(feedback);
        options.announce?.(feedback);
      }
      return sized;
    });
  }

  async markDelivered(
    events: readonly EventRef[],
    deliveredTo: ReplyAuthor["name"],
    options: DeliveryMarkOptions = {},
  ): Promise<MarkedEvent[]> {
    this.#assertOpen();
    const request = parseMessage(
      markDeliveredRequestSchema,
      { schemaVersion: SCHEMA_VERSION, events, deliveredTo },
      "mark delivered request",
    );
    return this.#markDelivery(request.events, (entry, storedEntry, now) => {
      if (storedEntry?.deliveredAt !== undefined && storedEntry.deliveredTo === request.deliveredTo) return null;
      return {
        ...entry,
        deliveredAt: entry.deliveredAt ?? now(),
        deliveredTo: request.deliveredTo,
      };
    }, options);
  }

  async acknowledge(events: readonly AcknowledgeEvent[], options: DeliveryMarkOptions = {}): Promise<MarkedEvent[]> {
    this.#assertOpen();
    const request = parseMessage(
      acknowledgeRequestSchema,
      { schemaVersion: SCHEMA_VERSION, events },
      "acknowledge request",
    );
    // As in #markDelivery, the first entry of a repeated event counts, also when it names no status.
    const seenStatuses = new Map<string, FeedbackStatus | undefined>();
    for (const { key, seenStatus } of request.events) if (!seenStatuses.has(key)) seenStatuses.set(key, seenStatus);
    const marked = await this.#markDelivery(request.events, (entry, storedEntry, now, key, feedback) => {
      if (storedEntry?.acknowledgedAt !== undefined) return null;
      const seen = key === feedbackEventKey(feedback.id) ? seenStatuses.get(key) : undefined;
      if (entry.acknowledgedAt === undefined && seen !== undefined && seen !== feedback.status) return null;
      return { ...entry, acknowledgedAt: entry.acknowledgedAt ?? now() };
    }, options);
    return marked.filter(({ delivery }) => delivery.acknowledgedAt !== undefined);
  }

  /**
   * Completes any outstanding directory sync and announcement for the visible record of `feedbackId`, including the
   * feedback folder's own sync when `create` could not finish it.
   * Like `create`, a visible change is announced even if the directory sync fails; if `announce` throws or is absent
   * while the sync failed, it stays pending for the next retry. Only succeeds once the directory sync has succeeded.
   */
  async #finishDeliveryWrite(feedbackId: string, feedback: Feedback, options: DeliveryMarkOptions): Promise<void> {
    let flushError: unknown = null;
    let flushFailed = false;
    try {
      if (this.#feedbackDirectoryUnflushed) await this.#syncFeedbackDirectory();
      if (!this.#flushedRecords.has(feedbackId)) {
        await syncDirectory(feedbackDirectoryPath(this.#root, feedbackId));
        this.#flushedRecords.add(feedbackId);
      }
    } catch (error) {
      flushError = error;
      flushFailed = true;
    }
    if (this.#pendingDeliveryAnnounce.has(feedbackId)) {
      if (options.announce !== undefined) {
        try {
          options.announce(feedback);
          this.#pendingDeliveryAnnounce.delete(feedbackId);
        } catch (error) {
          if (!flushFailed) throw error;
          // Both failed: keep both pending and report the flush failure below.
        }
      } else if (!flushFailed) {
        this.#pendingDeliveryAnnounce.delete(feedbackId);
      }
    }
    if (flushFailed) throw flushError;
  }

  /**
   * Applies `apply` to each requested event through the single write queue, grouping by item so each changed item is
   * written and announced once, and deduplicating returned events in first-seen request order.
   */
  async #markDelivery(
    events: readonly EventRef[],
    apply: (
      entry: EventDelivery, storedEntry: EventDelivery | undefined, now: () => string, key: string, feedback: Feedback,
    ) => EventDelivery | null,
    options: DeliveryMarkOptions,
  ): Promise<MarkedEvent[]> {
    const order: EventRef[] = [];
    const keysByFeedback = new Map<string, Set<string>>();
    for (const ref of events) {
      let keys = keysByFeedback.get(ref.feedbackId);
      if (!keys) {
        keys = new Set();
        keysByFeedback.set(ref.feedbackId, keys);
      }
      if (keys.has(ref.key)) continue;
      keys.add(ref.key);
      order.push(ref);
    }

    return this.#exclusive(async () => {
      const stored = new Map<string, Record<string, EventDelivery>>();
      for (const [feedbackId, keys] of keysByFeedback) {
        const current = await this.#read(feedbackId);
        if (!current) {
          this.#flushedRecords.delete(feedbackId);
          this.#pendingDeliveryAnnounce.delete(feedbackId);
          continue;
        }
        const delivery = feedbackDelivery(current.feedback);
        const storedDelivery = current.feedback.delivery;
        const rawDelivery = storedDelivery !== undefined && isRecord(current.json.delivery)
          ? current.json.delivery
          : undefined;
        const nextDelivery = rawDelivery ? { ...rawDelivery } : initialDelivery(current.json.delivery, delivery);
        let timestamp: string | undefined;
        const now = () => (timestamp ??= formatTimestamp(this.#clock.tick()));
        let matched = false;
        let changed = false;
        for (const key of keys) {
          if (!Object.hasOwn(delivery, key)) continue;
          matched = true;
          const storedEntry = storedDelivery && Object.hasOwn(storedDelivery, key) ? storedDelivery[key] : undefined;
          const next = apply(delivery[key]!, storedEntry, now, key, current.feedback);
          if (!next) continue;
          const rawEntry = rawDelivery && Object.hasOwn(rawDelivery, key) && isRecord(rawDelivery[key])
            ? rawDelivery[key]
            : undefined;
          nextDelivery[key] = rawEntry ? { ...rawEntry, ...next } : next;
          delivery[key] = next;
          changed = true;
        }
        if (changed) {
          const updatedAt = timestamp ?? formatTimestamp(this.#clock.tick());
          const json = { ...current.json, delivery: nextDelivery, updatedAt };
          const feedback = parseMessage(feedbackSchema, json, "feedback");
          this.#flushedRecords.delete(feedbackId);
          await replaceFileAtomic(
            this.paths.tmpDirectory,
            feedbackRecordPath(this.#root, feedbackId),
            `${JSON.stringify(json, null, 2)}\n`,
          );
          // Once renamed into place, the updated record is visible to readers: a failed directory sync or announcement
          // is completed on retry instead of skipped as a no-op.
          this.#pendingDeliveryAnnounce.add(feedbackId);
          await this.#finishDeliveryWrite(feedbackId, feedback, options);
          stored.set(feedbackId, feedbackDelivery(feedback));
        } else {
          if (matched) await this.#finishDeliveryWrite(feedbackId, current.feedback, options);
          stored.set(feedbackId, delivery);
        }
      }
      const marked: MarkedEvent[] = [];
      for (const ref of order) {
        const itemDelivery = stored.get(ref.feedbackId);
        if (itemDelivery && Object.hasOwn(itemDelivery, ref.key)) {
          marked.push({ feedbackId: ref.feedbackId, key: ref.key, delivery: itemDelivery[ref.key]! });
        }
      }
      return marked;
    });
  }

  async delete(feedbackId: string): Promise<void> {
    this.#assertOpen();
    assertSafeId(feedbackId, "feedback id");
    return this.#exclusive(() => this.#delete(feedbackId));
  }

  /** Deletes every item, one durable delete at a time, going on past one that fails. */
  async deleteAll(): Promise<{ deleted: string[]; failed: string[]; leftover: string[] }> {
    this.#assertOpen();
    return this.#exclusive(async () => {
      const deleted: string[] = [];
      const failed: string[] = [];
      const leftover: string[] = [];
      /** Private folders of failed writes removed here: gone for good only once the removal is flushed. */
      const staged: string[] = [];
      for (const entry of await listDirectory(this.paths.feedbackDirectory)) {
        // A new item a failed write could not remove: it was never published, but its comment and files are there.
        if (entry.isDirectory() && entry.name.startsWith(STAGING_PREFIX)) {
          await removeStaging(join(this.paths.feedbackDirectory, entry.name)).then(
            () => staged.push(entry.name),
            () => leftover.push(entry.name),
          );
          continue;
        }
        if (!entry.isDirectory() || !isSafeId(entry.name)) continue;
        try {
          await this.#delete(entry.name);
          deleted.push(entry.name);
        } catch (error) {
          if (!(error instanceof IterbarStoreError && error.code === "not_found")) failed.push(entry.name);
        }
      }
      // Items whose record went but whose folder (attachments) could not be removed: deleted, yet files remain. One
      // more try now; the next start's sweep removes what is still there.
      for (const feedbackId of deleted) {
        try {
          if (!(await directoryExists(feedbackDirectoryPath(this.#root, feedbackId)))) continue;
          await rm(feedbackDirectoryPath(this.#root, feedbackId), { recursive: true, force: true });
        } catch {
          leftover.push(feedbackId);
        }
      }
      // Removals an earlier Delete all could not flush stay pending until a flush succeeds, even when nothing is left
      // to remove now: without the flush, a power loss could still bring those folders back.
      const unflushed = [...new Set([...this.#unflushedStaging, ...staged])];
      if (deleted.length > 0 || unflushed.length > 0) {
        await this.#syncFeedbackDirectory().then(
          () => { this.#unflushedStaging = []; },
          () => {
            this.#unflushedStaging = unflushed;
            leftover.push(...unflushed.filter((name) => !leftover.includes(name)));
          },
        );
      }
      return { deleted, failed, leftover };
    });
  }

  async #delete(feedbackId: string): Promise<void> {
    {
      const record = await this.#read(feedbackId);
      // No record, but its directory is still there: an earlier delete removed the record and could not sync. A retry
      // finishes that delete (syncs, then cleans up) instead of reporting it gone before it is durable.
      const unfinished = !record && await directoryExists(feedbackDirectoryPath(this.#root, feedbackId));
      if (!record && !unfinished) throw new IterbarStoreError("not_found", `Feedback ${feedbackId} does not exist`);
      // The record goes first: a crash after it leaves a directory without feedback.json, which the next open sweeps,
      // so the item never comes back half deleted.
      await rm(feedbackRecordPath(this.#root, feedbackId), { force: true });
      // The delete is made durable before it is reported: if the sync fails, the removal could still be lost to a
      // crash, so the delete fails (the record may or may not be back after a restart; a listing shows which).
      await syncDirectory(feedbackDirectoryPath(this.#root, feedbackId));
      this.#flushedRecords.delete(feedbackId);
      this.#pendingDeliveryAnnounce.delete(feedbackId);
      // The record is gone for good: what follows is cleanup. If it fails, the next open sweeps the directory, which no
      // longer has a record.
      try {
        await rm(feedbackDirectoryPath(this.#root, feedbackId), { recursive: true, force: true });
        await this.#syncFeedbackDirectory();
      } catch {
        // Left for the sweep.
      }
    }
  }

  close(): Promise<void> {
    // Every call shares one shutdown, so none resolves before the writes drain and the lock is released.
    this.#closed = true;
    this.#closing ??= this.#writes.then(() => this.#lock.release());
    return this.#closing;
  }
}

/** Removes a new item's private folder, with all it holds. */
async function removeStaging(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true });
}

/**
 * Removes what an interrupted writer left behind: every temporary file, every new item's private folder that was never
 * renamed into place, every feedback directory without a `feedback.json` (a delete that could not clean up), and every
 * attachment file its record does not reference. Directories whose record cannot be read are left untouched, as is a
 * linked attachments folder. Advances the clock past every existing id and timestamp.
 */
async function sweep(paths: IterbarPaths, clock: StoreClock): Promise<void> {
  for (const entry of await listDirectory(paths.tmpDirectory)) {
    await rm(join(paths.tmpDirectory, entry.name), { recursive: true, force: true });
  }
  for (const entry of await listDirectory(paths.feedbackDirectory)) {
    // A new item a writer was putting together when it stopped: never published, so removed whole.
    if (entry.isDirectory() && entry.name.startsWith(STAGING_PREFIX)) {
      // One that can't be removed (a permission problem) is reported and left; no reader looks inside it.
      await removeStaging(join(paths.feedbackDirectory, entry.name)).catch((error: unknown) => {
        console.warn(`[iterbar] Could not remove ${entry.name}, left by an interrupted write: ${error instanceof Error ? error.message : String(error)}`);
      });
      continue;
    }
    if (!entry.isDirectory() || !isSafeId(entry.name)) continue;
    const feedbackId = entry.name;
    clock.observeId(feedbackId);
    const directory = feedbackDirectoryPath(paths.projectRoot, feedbackId);
    let text: string;
    try {
      text = await readFile(feedbackRecordPath(paths.projectRoot, feedbackId), "utf8");
    } catch (error) {
      if (errnoCode(error) !== "ENOENT") throw error;
      // A folder without a record (a delete that could not clean up): removed now if it can be. One that still
      // can't be (a permission problem) is reported and left, and the store opens all the same.
      try {
        await rm(directory, { recursive: true, force: true });
      } catch (cleanupError) {
        console.warn(`[iterbar] Could not remove ${directory}, left by a deleted item: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`);
      }
      continue;
    }
    let feedback: Feedback;
    try {
      feedback = parseMessageJson(feedbackSchema, text, "feedback");
    } catch {
      continue;
    }
    if (feedback.id !== feedbackId) continue;
    clock.observeTimestamp(feedback.createdAt);
    clock.observeTimestamp(feedback.updatedAt);
    for (const reply of feedback.replies) {
      clock.observeId(reply.id);
      clock.observeTimestamp(reply.createdAt);
    }
    for (const entry of Object.values(feedback.delivery ?? {})) {
      if (entry.deliveredAt !== undefined) clock.observeTimestamp(entry.deliveredAt);
      if (entry.acknowledgedAt !== undefined) clock.observeTimestamp(entry.acknowledgedAt);
    }
    const keep = new Set(referencedAttachments(feedback).map((ref) => {
      clock.observeId(ref.id);
      return attachmentFileName(ref);
    }));
    const attachments = attachmentsDirectoryPath(paths.projectRoot, feedbackId);
    if (await isLinked(attachments)) {
      // Cleaning up through it could remove files outside the project. Only this item's attachments are affected.
      console.warn(`[iterbar] Did not clean up ${attachments}: it is a symbolic link, which Iterbar does not follow; remove it`);
      continue;
    }
    for (const file of await listDirectory(attachments)) {
      if (!keep.has(file.name)) await rm(join(attachments, file.name), { recursive: true, force: true });
    }
  }
  await syncDirectory(paths.feedbackDirectory);
}

/**
 * Opens the feedback store of an absolute project root, creating `.iterbar/` and its `.gitignore` on first
 * use, and takes the single-writer lock. Throws `store_locked` ({@link StoreLockedError}) while another live
 * process owns the store, and `corrupt_store` for a refused store link. The project root must exist.
 */
export async function openFeedbackStore(projectRoot: string, options: OpenFeedbackStoreOptions = {}): Promise<FeedbackStore> {
  const paths = iterbarPaths(projectRoot);
  await assertStoreOwner(paths);
  try {
    await ensureDirectory(paths.directory, (path) => assertLinkedInside(paths.projectRoot, path));
  } catch (error) {
    if (errnoCode(error) === "ENOENT") {
      throw new IterbarStoreError("not_found", `Project root ${paths.projectRoot} does not exist`, { cause: error });
    }
    throw error;
  }
  await ensureDirectory(paths.tmpDirectory);
  await ensureGitignore(paths);
  await ensureDirectory(paths.feedbackDirectory);
  // Acquisition ends by checking that store.lock is still this process's, so the sweep runs as the owner.
  const lock = await acquireStoreLock(paths.lockFile, paths.tmpDirectory);
  try {
    const clock = new StoreClock(options.now);
    // Checked again right before the sweep, which removes files.
    await assertStorePaths(paths);
    await sweep(paths, clock);
    await lock.confirmAcquired();
    return new FileFeedbackStore(paths, lock, clock, options);
  } catch (error) {
    await lock.release();
    throw error;
  }
}
