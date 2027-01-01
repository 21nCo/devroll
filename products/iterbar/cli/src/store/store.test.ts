import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { renameSync, statSync } from "node:fs";
import { chmod, link, mkdir, readdir, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { feedbackSchema, MAX_ATTACHMENT_BYTES, parseMessageJson, type AttachmentRef, type Feedback } from "@iterbar/core";
import { attachmentPath, attachmentsDirectoryPath, feedbackDirectoryPath, feedbackRecordPath, iterbarPaths } from "@iterbar/core/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openFeedbackStore, type FeedbackStore, type OpenFeedbackStoreOptions } from "./store.js";
import { chooseVariantDraft, commentDraft, EVIDENCE, PNG, temporaryProject } from "./test-support/helpers.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, statSync: vi.fn(actual.statSync) };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, readFile: vi.fn(actual.readFile), readdir: vi.fn(actual.readdir) };
});

let root: string;
let cleanup: () => Promise<void>;
const stores: FeedbackStore[] = [];

beforeEach(async () => {
  ({ root, cleanup } = await temporaryProject());
});

afterEach(async () => {
  await Promise.all(stores.splice(0).map((store) => store.close()));
  await cleanup();
});

async function open(options?: OpenFeedbackStoreOptions): Promise<FeedbackStore> {
  const store = await openFeedbackStore(root, options);
  stores.push(store);
  return store;
}

async function reopen(store: FeedbackStore, options?: OpenFeedbackStoreOptions): Promise<FeedbackStore> {
  await store.close();
  return open(options);
}

/** A wall clock the test moves by hand. */
function manualClock(start: string) {
  let now = Date.parse(start);
  return { now: () => now, set: (time: string) => void (now = Date.parse(time)) };
}

const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const agent = { kind: "agent", name: "Claude Code" } as const;

describe.skipIf(process.platform === "win32")("feedback store permissions", () => {
  const mode = async (path: string) => (await stat(path)).mode & 0o777;

  it.each(["tmpDirectory", "feedbackDirectory"] as const)("reports a %s link whose target cannot be reached", async (name) => {
    const paths = iterbarPaths(root);
    const target = join(root, "linked-store");
    await mkdir(paths.directory);
    await mkdir(target);
    await symlink(target, paths[name]);
    const actual = (await vi.importActual<typeof import("node:fs")>("node:fs")).statSync;
    vi.mocked(statSync).mockImplementation((path, options) => {
      if (path === paths[name]) throw Object.assign(new Error("Permission denied"), { code: "EACCES" });
      return actual(path, options);
    });
    try {
      await expect(open()).rejects.toMatchObject({
        code: "corrupt_store",
        message: `${paths[name]} is a symbolic link, which Iterbar does not follow; remove it`,
      });
      expect(await readdir(paths.directory)).toEqual([name === "tmpDirectory" ? "tmp" : "feedback"]);
      expect(await readdir(target)).toEqual([]);
    } finally {
      vi.mocked(statSync).mockReset();
    }
  });

  it.each(["feedback write", "control log guard"])("refuses a %s when another account owns the replacement folder", async (operation) => {
    const store = await open();
    const directory = store.paths.feedbackDirectory;
    await rename(directory, join(root, "original-feedback"));
    await mkdir(directory);
    const actual = (await vi.importActual<typeof import("node:fs")>("node:fs")).statSync;
    vi.mocked(statSync).mockImplementation((path, options) => {
      const entry = actual(path, options);
      if (path === directory && entry) entry.uid = (process.geteuid?.() ?? 0) + 1;
      return entry;
    });
    try {
      const result = operation === "feedback write" ? store.create(chooseVariantDraft) : store.assertHeld();
      await expect(result).rejects.toThrow(`${directory} belongs to another account. Use a folder you own.`);
      expect(await readdir(directory)).toEqual([]);
    } finally {
      vi.mocked(statSync).mockReset();
    }
  });

  it.each([
    ["directory", false], ["tmpDirectory", false], ["feedbackDirectory", false],
    ["directory", true], ["tmpDirectory", true], ["feedbackDirectory", true],
  ] as const)("refuses another account's %s (linked: %s) without changing the store", async (name, linked) => {
    const paths = iterbarPaths(root);
    const path = paths[name];
    const directory = linked ? join(root, "linked-store") : path;
    if (name !== "directory") await mkdir(paths.directory);
    await mkdir(directory);
    if (linked) await symlink(directory, path);
    const contents = join(directory, "keep.txt");
    await writeFile(contents, "Keep this feedback.");
    const acl = () => process.platform === "darwin"
      ? execFileSync("/bin/ls", ["-lde", directory], { encoding: "utf8" }).split("\n").slice(1)
      : [];
    await chmod(directory, 0o770);
    if (process.platform === "darwin") execFileSync("/bin/chmod", ["+a", "everyone allow read", directory]);
    const previousAcl = acl();
    const otherUid = (await stat(directory)).uid + 1;
    const realUid = vi.spyOn(process, "getuid").mockReturnValue(otherUid);
    const actual = (await vi.importActual<typeof import("node:fs")>("node:fs")).statSync;
    vi.mocked(statSync).mockImplementation((candidate, options) => {
      const entry = actual(candidate, options);
      if (candidate === path && entry) entry.uid = otherUid;
      return entry;
    });
    try {
      await expect(open()).rejects.toThrow(`${path} belongs to another account. Use a folder you own.`);
      expect(await mode(directory)).toBe(0o770);
      expect(acl()).toEqual(previousAcl);
      expect(await readdir(directory)).toEqual(["keep.txt"]);
      expect(await readFile(contents, "utf8")).toBe("Keep this feedback.");
      if (name !== "directory") expect(await readdir(paths.directory)).toEqual([name === "tmpDirectory" ? "tmp" : "feedback"]);
    } finally {
      realUid.mockRestore();
      vi.mocked(statSync).mockReset();
    }
  });

  it("refuses to list or read feedback and attachments when another account owns the feedback folder", async () => {
    const store = await open();
    const item = await store.create(commentDraft, { screenshot: PNG, evidence: EVIDENCE });
    const [attachment] = await store.attachments(item.id);
    const directory = store.paths.feedbackDirectory;
    const actual = (await vi.importActual<typeof import("node:fs")>("node:fs")).statSync;
    vi.mocked(statSync).mockImplementation((path, options) => {
      const entry = actual(path, options);
      if (path === directory && entry) entry.uid = (process.geteuid?.() ?? 0) + 1;
      return entry;
    });
    vi.mocked(readdir).mockClear();
    vi.mocked(readFile).mockClear();
    try {
      for (const read of [
        () => store.list(), () => store.get(item.id), () => store.attachments(item.id),
        () => store.readAttachment(item.id, attachment!.id),
      ]) {
        await expect.soft(read()).rejects.toMatchObject({
          code: "corrupt_store",
          message: `${directory} belongs to another account. Use a folder you own.`,
        });
      }
      expect.soft(vi.mocked(readdir)).not.toHaveBeenCalled();
      expect(vi.mocked(readFile)).not.toHaveBeenCalled();
    } finally {
      vi.mocked(statSync).mockReset();
    }
  });

  it("creates feedback, attachments and replies for the owner only", async () => {
    const store = await open();
    const item = await store.create(commentDraft, { screenshot: PNG, evidence: EVIDENCE });
    const record = feedbackRecordPath(root, item.id);
    expect(await mode(record)).toBe(0o600);
    for (const ref of await store.attachments(item.id)) {
      expect(await mode(attachmentPath(root, item.id, ref))).toBe(0o600);
    }
    await store.reply(item.id, { author: agent, text: "Working on it." });
    expect(await mode(record)).toBe(0o600);
  });

  it("writes an older feedback record privately and protects old attachments inside the store", async () => {
    const store = await open();
    const item = await store.create(commentDraft, { screenshot: PNG, evidence: EVIDENCE });
    const record = feedbackRecordPath(root, item.id);
    const attachments = (await store.attachments(item.id)).map((ref) => attachmentPath(root, item.id, ref));
    for (const file of [record, ...attachments]) await chmod(file, 0o644);
    const reopened = await reopen(store);
    expect(await reopened.get(item.id)).toEqual(item);
    await reopened.reply(item.id, { author: agent, text: "Working on it." });
    expect(await mode(record)).toBe(0o600);
    expect(await mode(reopened.paths.feedbackDirectory)).toBe(0o700);
    for (const file of attachments) expect(await mode(file)).toBe(0o644);
  });

  it("creates private feedback directories and closes an older store directory", async () => {
    const store = await open();
    const item = await store.create(chooseVariantDraft);
    const { directory, feedbackDirectory, tmpDirectory } = store.paths;
    for (const path of [directory, feedbackDirectory, tmpDirectory, feedbackDirectoryPath(root, item.id), attachmentsDirectoryPath(root, item.id)]) {
      expect(await mode(path)).toBe(0o700);
    }
    await chmod(feedbackDirectory, 0o755);
    await reopen(store);
    expect(await mode(feedbackDirectory)).toBe(0o700);
  });

  it("closes the store folder without changing user files or files linked into it", async () => {
    const store = await open();
    const item = await store.create(chooseVariantDraft);
    const record = feedbackRecordPath(root, item.id);
    const notes = join(feedbackDirectoryPath(root, item.id), "notes.txt");
    const outside = join(root, "saved-feedback.json");
    await writeFile(notes, "user notes");
    await writeFile(outside, await readFile(record));
    await chmod(notes, 0o640);
    await chmod(outside, 0o644);
    await rm(record);
    await link(outside, record);
    await chmod(store.paths.feedbackDirectory, 0o755);
    await reopen(store);
    expect(await mode(notes)).toBe(0o640);
    expect(await mode(outside)).toBe(0o644);
    expect(await mode(store.paths.feedbackDirectory)).toBe(0o700);
  });

  it.skipIf(process.platform !== "darwin")("removes inherited ACLs from the store before writing feedback", async () => {
    execFileSync("/bin/chmod", ["+a", "everyone allow list,search,read,file_inherit,directory_inherit", root]);
    const { directory, feedbackDirectory, tmpDirectory } = iterbarPaths(root);
    await mkdir(feedbackDirectory, { recursive: true });
    await mkdir(tmpDirectory);
    const store = await open();
    const item = await store.create(chooseVariantDraft);
    for (const path of [feedbackDirectory, tmpDirectory, feedbackRecordPath(root, item.id)]) {
      expect(execFileSync("/bin/ls", ["-lde", path], { encoding: "utf8" })).not.toContain("group:everyone");
    }
    expect(execFileSync("/bin/ls", ["-lde", directory], { encoding: "utf8" })).toContain("group:everyone");
  });
});

describe(".iterbar/ setup", () => {
  it("creates .iterbar/.gitignore containing * on first use", async () => {
    await open();
    expect(await readFile(iterbarPaths(root).gitignoreFile, "utf8")).toBe("*\n");
  });

  it("leaves an existing .iterbar/.gitignore as it is", async () => {
    await (await open()).close();
    stores.length = 0;
    await writeFile(iterbarPaths(root).gitignoreFile, "*\n!notes.md\n");
    await open();
    expect(await readFile(iterbarPaths(root).gitignoreFile, "utf8")).toBe("*\n!notes.md\n");
  });

  it("refuses a project root that does not exist instead of creating it", async () => {
    await expect(openFeedbackStore(join(root, "missing"))).rejects.toMatchObject({ code: "not_found" });
    expect(await readdir(root)).toEqual([]);
  });

  it("refuses a relative project root", async () => {
    await expect(openFeedbackStore("relative/app")).rejects.toMatchObject({ code: "invalid_project_root" });
  });

  it("allows one writer per store, even within one process, until it closes", async () => {
    const first = await open();
    await expect(openFeedbackStore(root)).rejects.toMatchObject({ code: "store_locked", owner: { pid: process.pid } });
    await first.close();
    await open();
  });
});

describe("records", () => {
  it("round-trips a comment with screenshot and evidence, a variant choice, replies and status changes", async () => {
    const clock = manualClock("2026-11-04T10:00:00.000Z");
    let store = await open({ now: clock.now });

    const comment = await store.create(commentDraft, { screenshot: PNG, evidence: EVIDENCE });
    expect(comment).toMatchObject({
      kind: "comment",
      text: commentDraft.text,
      target: commentDraft.target,
      status: "open",
      replies: [],
      createdAt: "2026-11-04T10:00:00.000Z",
      updatedAt: "2026-11-04T10:00:00.000Z",
      screenshot: { kind: "screenshot", mediaType: "image/png", byteLength: PNG.byteLength, sha256: sha256(PNG) },
      evidence: {
        window: commentDraft.evidenceWindow,
        attachment: { kind: "evidence", mediaType: "application/json", byteLength: EVIDENCE.byteLength, sha256: sha256(EVIDENCE) },
      },
    });
    const choice = await store.create(chooseVariantDraft);
    expect(choice).toMatchObject({
      kind: "choose_variant",
      choice: { slot: "pricing", variant: "v2" },
      screenshot: null,
      evidence: null,
      screenshotUnavailableReason: "Capture was blocked by the page",
    });

    clock.set("2026-11-04T10:01:00.000Z");
    await store.reply(comment.id, { author: agent, text: "Working on it." });
    await store.setStatus(comment.id, "working");
    clock.set("2026-11-04T10:02:00.000Z");
    await store.reply(comment.id, { author: { kind: "user", name: null }, text: "Thanks" });
    const updated = await store.setStatus(comment.id, "done");
    expect(updated.replies.map((reply) => [reply.author.kind, reply.text])).toEqual([["agent", "Working on it."], ["user", "Thanks"]]);
    expect(updated).toMatchObject({ status: "done", createdAt: comment.createdAt });

    store = await reopen(store);
    expect(await store.list()).toEqual([updated, choice]);
    expect(await store.get(comment.id)).toEqual(updated);
    expect(await store.attachments(comment.id)).toEqual([comment.screenshot, comment.evidence?.attachment]);
    expect(await store.attachments(choice.id)).toEqual([]);
    expect((await store.readAttachment(comment.id, comment.screenshot?.id as string)).data).toEqual(PNG);
    expect((await store.readAttachment(comment.id, comment.evidence?.attachment.id as string)).data).toEqual(EVIDENCE);

    // The file is the protocol record, so other Iterbar readers parse it with the shared schema.
    const onDisk = parseMessageJson(feedbackSchema, await readFile(feedbackRecordPath(root, comment.id), "utf8"));
    expect(onDisk).toEqual(updated);
  });

  it("records a batch's size on the stored comments that carry one, and refuses a batch it does not hold", async () => {
    const store = await open();
    const inBatch = { ...commentDraft, evidenceWindow: null, batchId: "batch-1", batchSize: 3 };
    const first = await store.create({ ...inBatch, batchIndex: 0 });
    const third = await store.create({ ...inBatch, batchIndex: 2 });
    const other = await store.create({ ...commentDraft, evidenceWindow: null, batchId: "batch-2", batchSize: 3, batchIndex: 0 });
    const announced: string[] = [];
    const changed = await store.setBatchSize("batch-1", 2, { announce: (item) => void announced.push(item.id) });
    expect(announced).toEqual(changed.map((item) => item.id));
    expect(changed.map((item) => [item.id, item.batchSize])).toEqual(expect.arrayContaining([[first.id, 2], [third.id, 2]]));
    expect(changed).toHaveLength(2);
    expect((await store.list({ batchId: "batch-1" })).map((item) => item.batchSize)).toEqual([2, 2]);
    expect(await store.get(other.id)).toEqual(other);
    // The size it already has rewrites nothing, but answers (and announces) the comments again.
    const reannounced: string[] = [];
    const again = await store.setBatchSize("batch-1", 2, { announce: (item) => void reannounced.push(item.id) });
    expect(again).toEqual(expect.arrayContaining(changed));
    expect(again).toHaveLength(2);
    expect(reannounced.sort()).toEqual([first.id, third.id].sort());
    // A copy of a comment (resent after an edit) shares its index and counts once.
    await store.create({ ...inBatch, batchIndex: 2, text: "Edited copy", attemptId: "attempt-edited" });
    expect(await store.setBatchSize("batch-1", 2)).toHaveLength(3);
    // Fewer than the comments it holds: one arrived since the size was worked out.
    await expect(store.setBatchSize("batch-1", 1)).rejects.toMatchObject({ code: "batch_changed" });
    expect((await store.list({ batchId: "batch-1" })).map((item) => item.batchSize)).toEqual([2, 2, 2]);
    await expect(store.setBatchSize("batch-3", 2)).rejects.toMatchObject({ code: "not_found" });
    await expect(store.setBatchSize("batch-1", 0)).rejects.toMatchObject({ code: "invalid_request" });
  });

  it("changes a status with an expected one only while the item still has it", async () => {
    const store = await open();
    const item = await store.create(chooseVariantDraft);
    expect(await store.setStatus(item.id, "working", "open")).toMatchObject({ status: "working" });
    // The user archived it after the agent read it as open: the claim made from that read changes nothing.
    await store.setStatus(item.id, "archived");
    await expect(store.setStatus(item.id, "working", "open")).rejects.toMatchObject({ code: "status_changed" });
    expect(await store.get(item.id)).toMatchObject({ status: "archived" });
  });

  it("hands an item to the bar's agent and takes it back, each as one stamped write that a restart keeps", async () => {
    const store = await open();
    const item = await store.create(chooseVariantDraft);
    const handed = await store.setBarAgent(item.id, true);
    expect(handed.barAgent).toEqual({ since: handed.updatedAt });
    expect(Date.parse(handed.updatedAt)).toBeGreaterThan(Date.parse(item.updatedAt));
    // Asked again, nothing is written; a status change and a reply keep it.
    expect(await store.setBarAgent(item.id, true)).toEqual(handed);
    await store.setStatus(item.id, "archived");
    expect((await store.reply(item.id, { author: { kind: "user", name: null }, text: "Still this one" })).barAgent).toEqual(handed.barAgent);
    await store.close();
    stores.length = 0;
    const reopened = await open();
    expect((await reopened.get(item.id)).barAgent).toEqual(handed.barAgent);

    const back = await reopened.setBarAgent(item.id, false);
    expect(back.barAgent).toBeUndefined();
    expect(Date.parse(back.updatedAt)).toBeGreaterThan(Date.parse(handed.updatedAt));
    expect(await reopened.setBarAgent(item.id, false)).toEqual(back);
    expect((await reopened.get(item.id)).barAgent).toBeUndefined();
    await expect(reopened.setBarAgent("fb_missing00000", true)).rejects.toMatchObject({ code: "not_found" });
  });

  it("does not rewrite an item when its status is set to the current one", async () => {
    const clock = manualClock("2026-11-04T10:00:00.000Z");
    const store = await open({ now: clock.now });
    const item = await store.create(chooseVariantDraft);
    clock.set("2026-11-04T11:00:00.000Z");
    expect(await store.setStatus(item.id, "open")).toEqual(item);
    expect(await store.get(item.id)).toEqual(item);
  });

  it("filters the list by status, kind and since (updatedAt at or after)", async () => {
    const clock = manualClock("2026-11-04T10:00:00.000Z");
    const store = await open({ now: clock.now });
    const first = await store.create(chooseVariantDraft);
    clock.set("2026-11-04T10:10:00.000Z");
    const second = await store.create(commentDraft, { evidence: EVIDENCE });
    clock.set("2026-11-04T10:20:00.000Z");
    await store.setStatus(first.id, "resolved");
    const ids = async (query: Parameters<FeedbackStore["list"]>[0]) => (await store.list(query)).map((item) => item.id);

    expect(await ids({})).toEqual([first.id, second.id]);
    expect(await ids({ status: "open" })).toEqual([second.id]);
    expect(await ids({ kind: "choose_variant" })).toEqual([first.id]);
    expect(await ids({ since: "2026-11-04T10:10:00.000Z" })).toEqual([first.id, second.id]);
    expect(await ids({ since: "2026-11-04T10:10:00.001Z" })).toEqual([first.id]);
    expect(await ids({ since: "2026-11-04T10:10:00.000Z", status: "open", kind: "comment" })).toEqual([second.id]);
    await expect(store.list({ status: "closed" as never })).rejects.toMatchObject({ code: "invalid_message" });
  });

  it("keeps a draft's batchId and filters the list by it", async () => {
    const store = await open();
    const plain = { ...commentDraft, evidenceWindow: null };
    const alone = await store.create(plain);
    const first = await store.create({ ...plain, batchId: "batch-1" });
    const second = await store.create({ ...chooseVariantDraft, batchId: "batch-1" });
    await store.create({ ...plain, batchId: "batch-2" });
    expect(alone).not.toHaveProperty("batchId");
    expect((await store.get(first.id)).batchId).toBe("batch-1");
    expect((await store.list({ batchId: "batch-1" })).map((item) => item.id)).toEqual([first.id, second.id]);
    await expect(store.create({ ...plain, batchId: "Batch 1" })).rejects.toMatchObject({ code: "invalid_message" });
  });

  it("stores a comment's dev state as sent, and returns it unchanged from get and list", async () => {
    const store = await open();
    const devState = {
      controls: [{ id: "theme", kind: "select" as const, state: "dark" }, { id: "seed", kind: "action" as const, state: null }],
      actions: [{ id: "seed", input: { count: 2 }, at: "2026-11-04T09:59:00.000Z", by: "agent" as const }],
      clock: { now: "2026-11-01T08:00:00.000Z", offset: -100, frozen: true },
    };
    const created = await store.create({ ...commentDraft, evidenceWindow: null, devState });
    expect(created.devState).toEqual(devState);
    expect((await store.get(created.id)).devState).toEqual(devState);
    expect((await store.list()).find((item) => item.id === created.id)?.devState).toEqual(devState);
    const plain = await store.create({ ...commentDraft, evidenceWindow: null });
    expect(await store.get(plain.id)).not.toHaveProperty("devState");
  });

  it("keeps a reply from every concurrent writer in one process", async () => {
    const store = await open();
    const item = await store.create(chooseVariantDraft);
    await Promise.all(Array.from({ length: 20 }, (_, index) => store.reply(item.id, { author: agent, text: `reply ${index}` })));
    const { replies } = await store.get(item.id);
    expect(replies.map((reply) => reply.text).sort()).toEqual(Array.from({ length: 20 }, (_, index) => `reply ${index}`).sort());
    expect(new Set(replies.map((reply) => reply.id)).size).toBe(20);
  });
  it("applies concurrent replies and status changes in call order without losing any", async () => {
    const store = await open();
    const item = await store.create(chooseVariantDraft);
    const statuses = ["working", "needs-info", "done", "resolved"] as const;
    await Promise.all(statuses.flatMap((status, index) => [
      store.reply(item.id, { author: agent, text: `reply ${index}` }),
      store.setStatus(item.id, status),
    ]));
    const stored = await store.get(item.id);
    expect(stored.replies.map((reply) => reply.text)).toEqual(["reply 0", "reply 1", "reply 2", "reply 3"]);
    expect(stored.status).toBe("resolved");
  });

  it("finishes pending writes before close releases the lock", async () => {
    const store = await open();
    const item = await store.create(chooseVariantDraft);
    const pending = Array.from({ length: 5 }, (_, index) => store.reply(item.id, { author: agent, text: `reply ${index}` }));
    await store.close();
    await expect(Promise.all(pending)).resolves.toHaveLength(5);
    stores.length = 0;
    await expect((await open()).get(item.id)).resolves.toMatchObject({ replies: { length: 5 } });
  });

  it("makes every overlapping close wait for pending writes and the lock release", async () => {
    const store = await open();
    const item = await store.create(chooseVariantDraft);
    const pending = Array.from({ length: 5 }, (_, index) => store.reply(item.id, { author: agent, text: `reply ${index}` }));
    const first = store.close();
    await store.close();
    await expect(stat(iterbarPaths(root).lockFile)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(Promise.all(pending)).resolves.toHaveLength(5);
    await first;
    stores.length = 0;
    await expect((await open()).get(item.id)).resolves.toMatchObject({ replies: { length: 5 } });
  });

  it("stores the attachment bytes it was given, whatever the caller does to its buffers afterwards", async () => {
    let store = await open();
    // The first create holds the write queue, so the second is validated now and written later.
    let resume!: () => void;
    const paused = new Promise<void>((resolve) => (resume = resolve));
    store = await reopen(store, { afterAttachmentsWritten: () => paused });
    const first = store.create(commentDraft, { evidence: EVIDENCE });
    const screenshot = Buffer.from(PNG);
    const evidence = Buffer.from(EVIDENCE);
    const second = store.create(commentDraft, { screenshot, evidence });
    screenshot.fill(0);
    evidence.write("{not json");
    resume();
    await first;
    const item = await second;
    expect(item.screenshot).toMatchObject({ byteLength: PNG.byteLength, sha256: sha256(PNG) });
    expect(item.evidence?.attachment).toMatchObject({ byteLength: EVIDENCE.byteLength, sha256: sha256(EVIDENCE) });
    store = await reopen(store);
    expect((await store.readAttachment(item.id, item.screenshot?.id as string)).data).toEqual(PNG);
    expect((await store.readAttachment(item.id, item.evidence?.attachment.id as string)).data).toEqual(EVIDENCE);
  });

  it("keeps fields it does not know, from a newer v1 writer, when it adds a reply or changes the status", async () => {
    let store = await open();
    const item = await store.create(commentDraft, { evidence: EVIDENCE });
    await store.reply(item.id, { author: agent, text: "First" });
    const recordPath = feedbackRecordPath(root, item.id);
    type Json = Record<string, unknown> & { target: Record<string, unknown>; replies: Array<Record<string, unknown>> };
    const extended = JSON.parse(await readFile(recordPath, "utf8")) as Json;
    extended.labels = ["ui"];
    extended.target.frame = { name: "checkout" };
    extended.replies[0] = { ...extended.replies[0], editedAt: "2026-11-04T10:05:00.000Z" };
    await writeFile(recordPath, JSON.stringify(extended));

    store = await reopen(store);
    await store.reply(item.id, { author: { ...agent, token: "not stored" }, text: "Second" } as never);
    const updated = await store.setStatus(item.id, "done");
    expect(updated).toEqual(await store.get(item.id));
    store = await reopen(store);
    const onDisk = JSON.parse(await readFile(recordPath, "utf8")) as Json;
    expect(onDisk).toMatchObject({ labels: ["ui"], target: { frame: { name: "checkout" } }, status: "done" });
    expect(onDisk.replies.map((reply) => [reply.text, reply.editedAt]))
      .toEqual([["First", "2026-11-04T10:05:00.000Z"], ["Second", undefined]]);
    expect(onDisk.replies[1]?.author).toEqual(agent);
    expect(await store.get(item.id)).toEqual(updated);
  });

  it("saves a version 1 record as version 2 on its next write, keeping fields it does not know", async () => {
    let store = await open();
    const item = await store.create(chooseVariantDraft);
    const recordPath = feedbackRecordPath(root, item.id);
    const v2 = JSON.parse(await readFile(recordPath, "utf8")) as Record<string, unknown> & { choice: { slot: string; variant: string } };
    const { variant, ...choice } = v2.choice;
    const activeVariants = (v2.activeVariants as Array<{ slot: string; variant: string }>).map(({ slot, variant: name }) => ({ slot, version: name }));
    await writeFile(recordPath, JSON.stringify({ ...v2, schemaVersion: 1, choice: { ...choice, version: variant }, activeVariants, labels: ["ui"] }));

    store = await reopen(store);
    expect((await store.get(item.id)).kind === "choose_variant" && (await store.get(item.id))).toMatchObject({ choice: { variant } });
    await store.setStatus(item.id, "archived");
    const onDisk = JSON.parse(await readFile(recordPath, "utf8")) as Record<string, unknown>;
    expect(onDisk).toMatchObject({ schemaVersion: 2, status: "archived", choice: { variant }, labels: ["ui"] });
    expect(JSON.stringify(onDisk)).not.toContain('"version"');
  });

  it("deletes an item and its attachments", async () => {
    const store = await open();
    const item = await store.create(commentDraft, { screenshot: PNG, evidence: EVIDENCE });
    await store.delete(item.id);
    expect(await readdir(iterbarPaths(root).feedbackDirectory)).toEqual([]);
    await expect(store.get(item.id)).rejects.toMatchObject({ code: "not_found" });
    await expect(store.delete(item.id)).rejects.toMatchObject({ code: "not_found" });
  });

  // A read-only folder stops nobody running as root (CAP_DAC_OVERRIDE), so there the case can't be set up this way.
  it.skipIf(process.getuid?.() === 0)("opens even when a folder left by a delete can't be removed, and says so", async () => {
    const store = await open();
    const item = await store.create(commentDraft, { screenshot: PNG, evidence: EVIDENCE });
    await rm(feedbackRecordPath(root, item.id));
    await store.close();
    const { feedbackDirectory } = iterbarPaths(root);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    // The feedback folder is read-only, so the leftover folder in it can't be removed.
    await chmod(feedbackDirectory, 0o555);
    try {
      const reopened = await open();
      expect(await reopened.list()).toEqual([]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("left by a deleted item"));
      await reopened.close();
    } finally {
      await chmod(feedbackDirectory, 0o755);
      warn.mockRestore();
    }
  });

  it("finishes a delete whose record is gone but whose directory is still there", async () => {
    const store = await open();
    const item = await store.create(commentDraft, { screenshot: PNG, evidence: EVIDENCE });
    await rm(feedbackRecordPath(root, item.id));
    // Even with nothing left in it (an item without attachments restored without its empty folder).
    await rm(join(feedbackRecordPath(root, item.id), "..", "attachments"), { recursive: true });
    await store.delete(item.id);
    expect(await readdir(iterbarPaths(root).feedbackDirectory)).toEqual([]);
  });

  it("reports corrupt_store for a referenced attachment that is missing or altered", async () => {
    const store = await open();
    const item = await store.create(commentDraft, { screenshot: PNG, evidence: EVIDENCE });
    const screenshot = item.screenshot as AttachmentRef;
    const evidence = item.evidence?.attachment as AttachmentRef;
    await writeFile(attachmentPath(root, item.id, screenshot), Buffer.concat([PNG, Buffer.from([0])]));
    await rm(attachmentPath(root, item.id, evidence));
    await expect(store.readAttachment(item.id, screenshot.id)).rejects.toMatchObject({ code: "corrupt_store" });
    await expect(store.readAttachment(item.id, evidence.id)).rejects.toMatchObject({ code: "corrupt_store" });
  });
});

describe("batch continuity", () => {
  const plain = { ...commentDraft, evidenceWindow: null };
  const inBatch = (index: number, continues?: string) => ({
    ...plain, batchId: "batch-1", batchSize: 3, batchIndex: index, ...(continues ? { batchContinues: continues } : {}),
  });

  it("continues a batch while its stored comment is in the store, and does not store batchContinues", async () => {
    const store = await open();
    const first = await store.create(inBatch(0));
    const second = await store.create(inBatch(1, first.id));
    expect(second).toMatchObject({ batchId: "batch-1", batchIndex: 1 });
    expect(second).not.toHaveProperty("batchContinues");
    expect(JSON.parse(await readFile(feedbackRecordPath(root, second.id), "utf8"))).not.toHaveProperty("batchContinues");
  });

  it("refuses to continue a batch after a clear, or from a comment of another batch, and stores nothing", async () => {
    const store = await open();
    const first = await store.create(inBatch(0));
    const other = await store.create({ ...plain, batchId: "batch-2" });
    await expect(store.create(inBatch(1, other.id))).rejects.toMatchObject({ code: "batch_changed" });
    await store.deleteAll();
    await expect(store.create(inBatch(1, first.id))).rejects.toMatchObject({ code: "batch_changed" });
    expect(await store.list()).toEqual([]);
    expect(await readdir(iterbarPaths(root).feedbackDirectory)).toEqual([]);
  });

  it("checks the feedback folder as it is at the write, so a folder replaced while the daemon runs refuses the batch", async () => {
    const store = await open();
    const first = await store.create(inBatch(0));
    // Checked by the bar now, then the folder is swapped before its next comment arrives.
    expect((await store.list({ batchId: "batch-1" })).map((item) => item.id)).toEqual([first.id]);
    const { feedbackDirectory } = iterbarPaths(root);
    await rename(feedbackDirectory, `${feedbackDirectory}-old`);
    await mkdir(feedbackDirectory);
    await expect(store.create(inBatch(1, first.id))).rejects.toMatchObject({ code: "batch_changed" });
    expect(await readdir(feedbackDirectory)).toEqual([]);
    // A fresh batch is still stored in the replacement.
    expect(await store.create({ ...plain, batchId: "batch-3", batchIndex: 0 })).toMatchObject({ batchId: "batch-3" });
  });

  it("takes the comment back out when the folder is swapped after the check, while the comment is being written", async () => {
    const { feedbackDirectory } = iterbarPaths(root);
    let swap = false;
    const store = await open({
      afterAttachmentsWritten: async (feedbackId) => {
        if (!swap) return;
        // The new comment's folder moves away with the old feedback folder; an empty one takes its place, where the
        // comment's folder is made again as if the write had raced the swap.
        await rename(feedbackDirectory, `${feedbackDirectory}-old`);
        await mkdir(join(feedbackDirectory, feedbackId, "attachments"), { recursive: true });
      },
    });
    const first = await store.create(inBatch(0));
    swap = true;
    await expect(store.create(inBatch(1, first.id))).rejects.toMatchObject({ code: "batch_changed" });
    // No comment appears in the replacement; the folder made there by another writer is not this write's to remove.
    expect(await store.list()).toEqual([]);
  });

  it("never shows the comment in a folder replaced between the last check and the rename", async () => {
    const { feedbackDirectory } = iterbarPaths(root);
    let swap = false;
    let seenAtSwap: string[] | null = null;
    const store = await open({
      beforePublish: async () => {
        if (!swap) return;
        await rename(feedbackDirectory, `${feedbackDirectory}-old`);
        await mkdir(feedbackDirectory);
        // A crash here leaves the replacement as it is now.
        seenAtSwap = await readdir(feedbackDirectory);
      },
    });
    const first = await store.create(inBatch(0));
    swap = true;
    await expect(store.create(inBatch(1, first.id))).rejects.toMatchObject({ code: "batch_changed" });
    expect(seenAtSwap).toEqual([]);
    expect(await readdir(feedbackDirectory)).toEqual([]);
    expect(await store.list()).toEqual([]);
  });

  it("takes the comment back out of a replacement folder the rename put it in, and refuses the batch", async () => {
    const { feedbackDirectory } = iterbarPaths(root);
    let swap = false;
    const store = await open({
      beforePublish: async () => {
        if (!swap) return;
        // As if the rename looked up its source in the old folder and its target in the replacement: the private
        // folder ends up in the replacement, and the rename puts the comment there.
        await rename(feedbackDirectory, `${feedbackDirectory}-old`);
        await mkdir(feedbackDirectory);
        for (const name of await readdir(`${feedbackDirectory}-old`)) {
          if (name.startsWith(".new-")) await rename(join(`${feedbackDirectory}-old`, name), join(feedbackDirectory, name));
        }
      },
    });
    const first = await store.create(inBatch(0));
    swap = true;
    await expect(store.create(inBatch(1, first.id))).rejects.toMatchObject({ code: "batch_changed" });
    expect(await readdir(feedbackDirectory)).toEqual([]);
    expect(await readdir(`${feedbackDirectory}-old`)).toEqual([first.id]);
  });

  it("takes the comment back out when the batch's comment is removed in place after the last check", async () => {
    let remove: string | null = null;
    const store = await open({
      beforePublish: async () => {
        if (remove !== null) await rm(join(iterbarPaths(root).feedbackDirectory, remove), { recursive: true, force: true });
      },
    });
    const first = await store.create(inBatch(0));
    remove = first.id;
    await expect(store.create(inBatch(1, first.id))).rejects.toMatchObject({ code: "batch_changed" });
    expect(await readdir(iterbarPaths(root).feedbackDirectory)).toEqual([]);
  });

  it("reports a feedback folder moved away under a continuation as batch_changed, not a failed write", async () => {
    const { feedbackDirectory } = iterbarPaths(root);
    let move = false;
    // The clock is read after the first check and before the comment's folder is made: the folder goes then.
    const store = await open({
      now: () => {
        if (move) {
          move = false;
          renameSync(feedbackDirectory, `${feedbackDirectory}-old`);
        }
        return Date.now();
      },
    });
    const first = await store.create(inBatch(0));
    move = true;
    await expect(store.create(inBatch(1, first.id))).rejects.toMatchObject({ code: "batch_changed" });
    expect(move).toBe(false);
  });

  it("lists a batch only once the writes queued before the listing have landed", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const store = await open({ afterAttachmentsWritten: () => held });
    const writing = store.create(inBatch(0));
    let listed: Feedback[] | null = null;
    const listing = store.list({ batchId: "batch-1" }).then((items) => {
      listed = items;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(listed).toBeNull();
    release();
    const created = await writing;
    await listing;
    expect(listed!.map((item) => item.id)).toEqual([created.id]);
  });

  it("leaves an item of the replacement folder alone when it has the id of the continuation it refuses", async () => {
    const { feedbackDirectory } = iterbarPaths(root);
    let swap = false;
    let other: Feedback | null = null;
    const store = await open({
      afterAttachmentsWritten: async (feedbackId) => {
        if (!swap) return;
        // Another store's folder takes this one's place, holding an item that happens to have the same id.
        await rename(feedbackDirectory, `${feedbackDirectory}-old`);
        await mkdir(join(feedbackDirectory, feedbackId, "attachments"), { recursive: true });
        other = { ...plain, id: feedbackId, screenshot: null, evidence: null, replies: [], status: "open",
          createdAt: "2026-11-04T10:00:00.000Z", updatedAt: "2026-11-04T10:00:00.000Z" } as Feedback;
        await writeFile(feedbackRecordPath(root, feedbackId), JSON.stringify(other));
      },
    });
    const first = await store.create(inBatch(0));
    swap = true;
    await expect(store.create(inBatch(1, first.id))).rejects.toMatchObject({ code: "batch_changed" });
    expect((await store.list()).map((item) => [item.id, item.text])).toEqual([[other!.id, other!.text]]);
  });

  it("leaves a record-only item of a folder swapped in right after the comment's folder was made", async () => {
    const { feedbackDirectory } = iterbarPaths(root);
    let swap = false;
    let otherId: string | null = null;
    const store = await open({
      afterDirectoryCreated: async (feedbackId) => {
        if (!swap) return;
        // Right after the comment's folder is made, the replacement holds an item with the same id and no attachments
        // folder: feedback.json alone.
        await rename(feedbackDirectory, `${feedbackDirectory}-old`);
        await mkdir(join(feedbackDirectory, feedbackId), { recursive: true });
        otherId = feedbackId;
        await writeFile(feedbackRecordPath(root, feedbackId), JSON.stringify({ ...plain, id: feedbackId, text: "Another store's",
          screenshot: null, evidence: null, replies: [], status: "open",
          createdAt: "2026-11-04T10:00:00.000Z", updatedAt: "2026-11-04T10:00:00.000Z" }));
      },
    });
    const first = await store.create(inBatch(0));
    swap = true;
    await expect(store.create(inBatch(1, first.id))).rejects.toMatchObject({ code: "batch_changed" });
    expect((await store.list()).map((item) => [item.id, item.text])).toEqual([[otherId, "Another store's"]]);
  });

  it("continues a batch after the project moves, intact, between two daemon starts, but not in an empty replacement", async () => {
    const project = join(root, "shop");
    const moved = join(root, "shop-renamed");
    await mkdir(project);
    const before = await openFeedbackStore(project);
    const first = await before.create(inBatch(0));
    await before.close();
    await rename(project, moved);
    const after = await openFeedbackStore(moved);
    stores.push(after);
    expect(await after.create(inBatch(1, first.id))).toMatchObject({ batchId: "batch-1", batchIndex: 1 });
    await after.close();
    // An empty project at the old path, even with the same name, holds nothing of the batch.
    await mkdir(project);
    const replacement = await openFeedbackStore(project);
    stores.push(replacement);
    await expect(replacement.create(inBatch(2, first.id))).rejects.toMatchObject({ code: "batch_changed" });
  });

  // Root removes files from a read-only folder all the same.
  it.skipIf(process.getuid?.() === 0)("still continues a batch after a Delete all that left the record in place", async () => {
    const store = await open();
    const first = await store.create(inBatch(0));
    const directory = join(iterbarPaths(root).feedbackDirectory, first.id);
    // The record's folder cannot be written, so its record cannot be removed.
    await chmod(directory, 0o555);
    try {
      expect(await store.deleteAll()).toMatchObject({ deleted: [], failed: [first.id] });
    } finally {
      await chmod(directory, 0o755);
    }
    expect(await store.create(inBatch(1, first.id))).toMatchObject({ batchIndex: 1 });
  });

  it("refuses batchContinues without a batchId", async () => {
    const store = await open();
    const first = await store.create(inBatch(0));
    await expect(store.create({ ...plain, batchContinues: first.id })).rejects.toMatchObject({ code: "invalid_message" });
    await expect(store.create({ ...inBatch(1), batchContinues: "Not An Id" })).rejects.toMatchObject({ code: "invalid_message" });
  });

  it("reads records without batch fields, and refuses a continuation that names one", async () => {
    const store = await open();
    const legacy = await store.create(plain);
    expect(await store.get(legacy.id)).not.toHaveProperty("batchId");
    await expect(store.create(inBatch(0, legacy.id))).rejects.toMatchObject({ code: "batch_changed" });
  });
});

describe("draft attempts", () => {
  it("files a draft sent again with the same attempt once, answering with the first item", async () => {
    const store = await open();
    const first = await store.create({ ...commentDraft, evidenceWindow: null, attemptId: "attempt-1" });
    const again = await store.create({ ...commentDraft, evidenceWindow: null, attemptId: "attempt-1", batchId: "batch-2", batchIndex: 0 });
    expect(again).toEqual(first);
    expect(again).not.toHaveProperty("attemptId");
    expect(JSON.parse(await readFile(feedbackRecordPath(root, first.id), "utf8"))).not.toHaveProperty("attemptId");
    const other = await store.create({ ...commentDraft, evidenceWindow: null, attemptId: "attempt-2" });
    expect((await store.list()).map((item) => item.id)).toEqual([first.id, other.id]);
  });

  it("files a draft again when another item now has its first item's id", async () => {
    const store = await open();
    const first = await store.create({ ...commentDraft, evidenceWindow: null, attemptId: "attempt-1" });
    // Another store's item with the same id, created at another time, is in its place.
    const record = JSON.parse(await readFile(feedbackRecordPath(root, first.id), "utf8")) as Feedback;
    await writeFile(feedbackRecordPath(root, first.id), JSON.stringify({ ...record, text: "Another store's",
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" }));
    const again = await store.create({ ...commentDraft, evidenceWindow: null, attemptId: "attempt-1" });
    expect(again.id).not.toBe(first.id);
    expect((await store.list()).map((item) => item.text)).toEqual(["Another store's", commentDraft.text]);
  });

  it("files a draft again in a swapped-in folder whose item has its first item's id and creation time", async () => {
    const clock = manualClock("2026-11-04T10:00:00.000Z");
    const store = await open({ now: clock.now });
    const draft = { ...commentDraft, evidenceWindow: null, attemptId: "attempt-1" };
    const first = await store.create(draft);
    // Another project's store, on the same clock, makes an item with the same id and time.
    const other = join(root, "other");
    await mkdir(other);
    const otherStore = await openFeedbackStore(other, { now: () => Date.parse("2026-11-04T10:00:00.000Z") });
    const twin = await otherStore.create({ ...commentDraft, evidenceWindow: null, text: "Another store's" });
    await otherStore.close();
    expect([twin.id, twin.createdAt]).toEqual([first.id, first.createdAt]);
    const { feedbackDirectory } = iterbarPaths(root);
    await rename(feedbackDirectory, `${feedbackDirectory}-old`);
    await rename(iterbarPaths(other).feedbackDirectory, feedbackDirectory);
    const again = await store.create(draft);
    expect(again.id).not.toBe(first.id);
    expect((await store.list()).map((item) => item.text)).toEqual(["Another store's", commentDraft.text]);
  });

  it("files a draft again once its first item was deleted", async () => {
    const store = await open();
    const first = await store.create({ ...commentDraft, evidenceWindow: null, attemptId: "attempt-1" });
    await store.delete(first.id);
    const again = await store.create({ ...commentDraft, evidenceWindow: null, attemptId: "attempt-1" });
    expect(again.id).not.toBe(first.id);
    expect((await store.list()).map((item) => item.id)).toEqual([again.id]);
  });
});

describe("ids and timestamps", () => {
  it("are strictly increasing when the clock stands still or goes back, including after a reopen", async () => {
    const clock = manualClock("2026-11-04T10:00:00.000Z");
    let store = await open({ now: clock.now });
    const items: Feedback[] = [];
    for (let index = 0; index < 3; index += 1) items.push(await store.create(chooseVariantDraft));
    clock.set("2026-11-04T09:00:00.000Z");
    items.push(await store.create(commentDraft, { screenshot: PNG, evidence: EVIDENCE }));
    const replied = await store.reply(items[0]?.id as string, { author: agent, text: "Seen" });

    store = await reopen(store, { now: clock.now });
    clock.set("2026-11-04T08:00:00.000Z");
    items.push(await store.create(chooseVariantDraft));
    const later = await store.reply(items[0]?.id as string, { author: agent, text: "Again" });

    const ids = [
      ...items.slice(0, 3).map((item) => item.id),
      items[3]?.id,
      items[3]?.screenshot?.id,
      items[3]?.evidence?.attachment.id,
      replied.replies[0]?.id,
      items[4]?.id,
      later.replies[1]?.id,
    ] as string[];
    const suffixes = ids.map((id) => id.slice(3));
    expect([...suffixes].sort()).toEqual(suffixes);
    expect(new Set(suffixes).size).toBe(suffixes.length);
    expect(ids.every((id) => /^(fb|rp|at)_[0-9a-z]{9}_[0-9a-z]{4}$/.test(id))).toBe(true);

    const times = items.map((item) => Date.parse(item.createdAt));
    expect([...times].sort((a, b) => a - b)).toEqual(times);
    expect(Date.parse(later.updatedAt)).toBeGreaterThanOrEqual(Date.parse(replied.updatedAt));
    expect((await store.list()).map((item) => item.id)).toEqual(items.map((item) => item.id));
  });
});

describe("rejected requests", () => {
  it("throws typed errors and writes nothing for invalid drafts and attachments", async () => {
    const store = await open();
    const rejects = (promise: Promise<unknown>, code: string) => expect(promise).rejects.toMatchObject({ code });

    await rejects(store.create({ ...commentDraft, text: "  " }), "invalid_message");
    await rejects(store.create({ ...commentDraft, schemaVersion: 3 } as never), "unsupported_schema_version");
    await rejects(store.create(commentDraft, { screenshot: PNG }), "invalid_request");
    await rejects(store.create(chooseVariantDraft, { evidence: EVIDENCE }), "invalid_request");
    await rejects(store.create(chooseVariantDraft, { screenshot: PNG }), "invalid_request");
    await rejects(store.create(commentDraft, { screenshot: Buffer.from("GIF89a"), evidence: EVIDENCE }), "invalid_request");
    // A PNG signature alone, a truncated image, a bad chunk CRC, a missing IHDR, IDAT or IEND, a second IHDR,
    // a nonempty IEND (with a valid CRC) and trailing bytes.
    const chunks = (bytes: Buffer) => [bytes.subarray(0, 33), bytes.subarray(33, 58), bytes.subarray(58)] as const;
    const [head, idat, iend] = chunks(PNG);
    const chunk = (type: string, data: Buffer) => {
      const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
      const crc = Buffer.alloc(4);
      crc.writeUInt32BE(crc32(body));
      const length = Buffer.alloc(4);
      length.writeUInt32BE(data.byteLength);
      return Buffer.concat([length, body, crc]);
    };
    expect(chunk("IEND", Buffer.alloc(0))).toEqual(iend);
    const badCrc = Buffer.from(PNG);
    badCrc.writeUInt8(badCrc.readUInt8(PNG.byteLength - 13) ^ 0xff, PNG.byteLength - 13);
    for (const screenshot of [
      PNG.subarray(0, 8),
      PNG.subarray(0, 29),
      PNG.subarray(0, PNG.byteLength - 1),
      badCrc,
      Buffer.concat([PNG.subarray(0, 8), idat, iend]),
      Buffer.concat([head, iend]),
      Buffer.concat([head, idat]),
      Buffer.concat([head, head.subarray(8), idat, iend]),
      Buffer.concat([head, idat, chunk("IEND", Buffer.from("x"))]),
      Buffer.concat([PNG, Buffer.from([0])]),
    ]) {
      await rejects(store.create(commentDraft, { screenshot, evidence: EVIDENCE }), "invalid_request");
    }
    await rejects(store.create(commentDraft, { evidence: Buffer.from("{not json") }), "invalid_request");
    await rejects(store.create(commentDraft, { evidence: new Uint8Array(0) }), "invalid_request");
    const tooLarge = Buffer.concat([PNG, Buffer.alloc(MAX_ATTACHMENT_BYTES + 1 - PNG.byteLength)]);
    await rejects(store.create(commentDraft, { screenshot: tooLarge, evidence: EVIDENCE }), "payload_too_large");

    expect(await readdir(iterbarPaths(root).feedbackDirectory)).toEqual([]);
    expect(await readdir(iterbarPaths(root).tmpDirectory)).toEqual([]);
  });

  it("throws not_found for unknown items and attachments, and invalid_path_segment for unsafe ids", async () => {
    const store = await open();
    const item = await store.create(chooseVariantDraft);
    const rejects = (promise: Promise<unknown>, code: string) => expect(promise).rejects.toMatchObject({ code });

    await rejects(store.get("fb_missing"), "not_found");
    await rejects(store.attachments("fb_missing"), "not_found");
    await rejects(store.reply("fb_missing", { author: agent, text: "Hi" }), "not_found");
    await rejects(store.setStatus("fb_missing", "done"), "not_found");
    await rejects(store.readAttachment(item.id, "at_missing"), "not_found");
    await rejects(store.get("../outside"), "invalid_path_segment");
    await rejects(store.reply("../outside", { author: agent, text: "Hi" }), "invalid_path_segment");
    await rejects(store.reply(item.id, { author: agent, text: " " }), "invalid_message");
    await rejects(store.setStatus(item.id, "closed" as never), "invalid_message");
    expect(await store.get(item.id)).toEqual(item);
  });

  it("throws store_closed after close", async () => {
    const store = await open();
    const item = await store.create(chooseVariantDraft);
    await store.close();
    await expect(store.get(item.id)).rejects.toMatchObject({ code: "store_closed" });
    await expect(store.setStatus(item.id, "done")).rejects.toMatchObject({ code: "store_closed" });
    await expect(store.close()).resolves.toBeUndefined();
  });

  it("stops writing with lock_lost once its lock file has been replaced", async () => {
    const store = await open();
    const item = await store.create(chooseVariantDraft);
    const { lockFile } = iterbarPaths(root);
    await rename(lockFile, `${lockFile}.moved`);
    await writeFile(lockFile, await readFile(`${lockFile}.moved`));

    await expect(store.setStatus(item.id, "done")).rejects.toMatchObject({ code: "lock_lost" });
    expect((await store.get(item.id)).status).toBe("open");
    await store.close();
    // The replacement is not this store's lock, so close leaves it.
    expect(await readFile(lockFile, "utf8")).toContain(`"pid":${process.pid}`);
  });
});
