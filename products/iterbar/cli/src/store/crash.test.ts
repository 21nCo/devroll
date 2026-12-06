import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { attachmentPath, attachmentsDirectoryPath, feedbackDirectoryPath, feedbackRecordPath, iterbarPaths } from "@iterbar/core/node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openFeedbackStore } from "./store.js";
import { commentDraft, EVIDENCE, PNG, StoreProcess, temporaryProject } from "./test-support/helpers.js";

let root: string;
let cleanup: () => Promise<void>;

beforeEach(async () => {
  ({ root, cleanup } = await temporaryProject());
});

afterEach(async () => {
  await cleanup();
});

async function present(path: string): Promise<boolean> {
  return stat(path).then(() => true, () => false);
}

describe("interrupted writes", () => {
  it.each([
    ["crash-after-attachments", "attachments-written", 2],
    ["crash-before-publish", "ready-to-publish", 3],
  ] as const)("never exposes an item whose writer was killed before it was in place (%s), and sweeps its files on next open", async (mode, event, files) => {
    const before = await openFeedbackStore(root);
    const kept = await before.create(commentDraft, { screenshot: PNG, evidence: EVIDENCE });
    await before.close();

    const writer = new StoreProcess(mode, root, commentDraft);
    await writer.next("ready");
    writer.go();
    const { feedbackId } = await writer.next(event);
    const orphan = feedbackId as string;
    // What was written is in the item's private folder, and nothing is at the item's own folder.
    const feedback = iterbarPaths(root).feedbackDirectory;
    const staging = (await readdir(feedback)).filter((name) => name.startsWith(".new-"));
    expect(staging).toHaveLength(1);
    const staged = await readdir(join(feedback, staging[0]!), { recursive: true });
    expect(staged.filter((name) => name.includes("."))).toHaveLength(files);
    expect(await present(feedbackDirectoryPath(root, orphan))).toBe(false);
    await writer.kill();

    const store = await openFeedbackStore(root);
    try {
      expect(await readdir(feedback)).toEqual([kept.id]);
      expect((await store.list()).map((item) => item.id)).toEqual([kept.id]);
      await expect(store.get(orphan)).rejects.toMatchObject({ code: "not_found" });
      for (const attachment of await store.attachments(kept.id)) {
        expect((await store.readAttachment(kept.id, attachment.id)).data.byteLength).toBe(attachment.byteLength);
      }
    } finally {
      await store.close();
    }
  }, 30_000);

  it("sweeps temporary files and unreferenced attachment files, and keeps referenced ones", async () => {
    const first = await openFeedbackStore(root);
    const item = await first.create(commentDraft, { screenshot: PNG, evidence: EVIDENCE });
    await first.close();
    const paths = iterbarPaths(root);
    // A write interrupted before its rename, and an attachment file no record references.
    await writeFile(join(paths.tmpDirectory, "write-1-1-abc.tmp"), "{\"partial\":");
    await mkdir(join(paths.tmpDirectory, "nested"));
    const stray = attachmentPath(root, item.id, { id: "at_stray", kind: "screenshot" });
    await writeFile(stray, PNG);

    const store = await openFeedbackStore(root);
    try {
      expect(await readdir(paths.tmpDirectory)).toEqual([]);
      expect(await present(stray)).toBe(false);
      expect(await store.get(item.id)).toEqual(item);
      const screenshot = await store.readAttachment(item.id, item.screenshot?.id as string);
      expect(screenshot.data).toEqual(PNG);
      expect(await readFile(feedbackRecordPath(root, item.id), "utf8")).toContain(item.id);
    } finally {
      await store.close();
    }
  });

  it("leaves an unreadable record and its attachments in place", async () => {
    const first = await openFeedbackStore(root);
    const item = await first.create(commentDraft, { screenshot: PNG, evidence: EVIDENCE });
    await first.close();
    await writeFile(feedbackRecordPath(root, item.id), "{");

    const store = await openFeedbackStore(root);
    try {
      expect(await readdir(attachmentsDirectoryPath(root, item.id))).toHaveLength(2);
      await expect(store.get(item.id)).rejects.toMatchObject({ code: "corrupt_store" });
    } finally {
      await store.close();
    }
  });
});
