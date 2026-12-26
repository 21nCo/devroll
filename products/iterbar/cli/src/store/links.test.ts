import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { feedbackEventKey } from "@iterbar/core";
import { attachmentPath, attachmentsDirectoryPath, feedbackDirectoryPath, iterbarPaths } from "@iterbar/core/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONTROL_RUNS_FILE, ControlRunLog } from "../daemon/controls.js";
import { openFeedbackStore, type FeedbackStore } from "./store.js";
import { commentDraft, PNG, temporaryProject } from "./test-support/helpers.js";

const plainDraft = { ...commentDraft, evidenceWindow: null };
const refused = { code: "corrupt_store", message: expect.stringContaining("symbolic link") };

let root: string;
let outside: string;
let cleanup: () => Promise<void>;
const stores: FeedbackStore[] = [];

/** Links a folder; a junction on Windows, which needs no privilege there. */
const linkFolder = (target: string, path: string) => symlink(target, path, "junction");

async function open(): Promise<FeedbackStore> {
  const store = await openFeedbackStore(root);
  stores.push(store);
  return store;
}

/** The folder outside the project holds only what the test put there, unchanged. */
async function expectOutsideUntouched(): Promise<void> {
  expect((await readdir(outside)).sort()).toEqual(["folder", "keep.txt"]);
  expect(await readFile(join(outside, "keep.txt"), "utf8")).toBe("keep\n");
  expect(await readdir(join(outside, "folder"))).toEqual(["inner.txt"]);
}

beforeEach(async () => {
  ({ root, cleanup } = await temporaryProject());
  outside = await realpath(await mkdtemp(join(tmpdir(), "iterbar-outside-")));
  await writeFile(join(outside, "keep.txt"), "keep\n");
  await mkdir(join(outside, "folder"));
  await writeFile(join(outside, "folder", "inner.txt"), "inner\n");
});

afterEach(async () => {
  await Promise.all(stores.splice(0).map((store) => store.close()));
  await cleanup();
  await rm(outside, { recursive: true, force: true });
});

describe("links inside .iterbar/", () => {
  it.each(["directory", "tmpDirectory", "feedbackDirectory"] as const)("refuses to open a store whose %s is a link", async (name) => {
    const paths = iterbarPaths(root);
    if (name !== "directory") await mkdir(paths.directory);
    await linkFolder(outside, paths[name]);
    await expect(openFeedbackStore(root)).rejects.toMatchObject(refused);
    await expectOutsideUntouched();
  });

  it("refuses a .iterbar that leads to nothing or to the project itself", async () => {
    const { directory } = iterbarPaths(root);
    await linkFolder(join(root, "gone"), directory);
    await expect(openFeedbackStore(root)).rejects.toMatchObject(refused);
    await rm(directory);
    await linkFolder(root, directory);
    await expect(openFeedbackStore(root)).rejects.toMatchObject(refused);
    expect(await readdir(root)).toEqual([".iterbar"]);
  });

  it("uses a .iterbar linked to a folder inside the project, until it leads outside", async () => {
    const { directory } = iterbarPaths(root);
    const vault = join(root, "vault");
    await mkdir(vault);
    await linkFolder(vault, directory);
    const store = await open();
    const item = await store.create(plainDraft);
    const events = [{ feedbackId: item.id, key: feedbackEventKey(item.id) }];
    expect(await store.markDelivered(events, "agent-a")).toHaveLength(1);
    expect(await readdir(join(vault, "feedback"))).toEqual([item.id]);
    await rm(directory);
    await linkFolder(outside, directory);
    await expect(store.acknowledge(events)).rejects.toMatchObject(refused);
    await expect(store.assertHeld()).rejects.toMatchObject(refused);
    await expectOutsideUntouched();
    // Back in place, so the store can release its lock.
    await rm(directory);
    await linkFolder(vault, directory);
    expect(await store.acknowledge(events)).toHaveLength(1);
  });

  it("opens past an item's linked attachments folder without cleaning up through it", async () => {
    const store = await open();
    const item = await store.create(plainDraft, { screenshot: PNG });
    const other = await store.create(plainDraft);
    await store.close();
    const attachments = attachmentsDirectoryPath(root, item.id);
    await rm(attachments, { recursive: true });
    await linkFolder(outside, attachments);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const reopened = await open();
      expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(attachments));
      for (const { id } of [item, other]) {
        expect(await reopened.acknowledge([{ feedbackId: id, key: feedbackEventKey(id) }])).toHaveLength(1);
      }
      await expect(reopened.readAttachment(item.id, item.screenshot?.id ?? "")).rejects.toMatchObject(refused);
    } finally {
      warn.mockRestore();
    }
    await expectOutsideUntouched();
  });

  it.each(["tmpDirectory", "feedbackDirectory"] as const)("refuses every write once %s became a link", async (name) => {
    const store = await open();
    const item = await store.create(plainDraft);
    const events = [{ feedbackId: item.id, key: feedbackEventKey(item.id) }];
    await rename(store.paths[name], join(root, "moved"));
    await linkFolder(outside, store.paths[name]);
    await expect(store.markDelivered(events, "agent-a")).rejects.toMatchObject(refused);
    await expect(store.acknowledge(events)).rejects.toMatchObject(refused);
    await expect(store.reply(item.id, { author: { kind: "user", name: null }, text: "Again" })).rejects.toMatchObject(refused);
    await expect(store.create(plainDraft)).rejects.toMatchObject(refused);
    await expect(store.deleteAll()).rejects.toMatchObject(refused);
    await expect(store.assertHeld()).rejects.toMatchObject(refused);
    await expectOutsideUntouched();
  });

  it("neither reads, marks nor deletes an item whose folder is a link", async () => {
    const store = await open();
    const item = await store.create(plainDraft);
    const directory = feedbackDirectoryPath(root, item.id);
    const moved = join(root, "moved");
    await rename(directory, moved);
    await linkFolder(moved, directory);
    const record = await readFile(join(moved, "feedback.json"), "utf8");
    await expect(store.get(item.id)).rejects.toMatchObject(refused);
    await expect(store.markDelivered([{ feedbackId: item.id, key: feedbackEventKey(item.id) }], "agent-a")).rejects.toMatchObject(refused);
    await expect(store.delete(item.id)).rejects.toMatchObject(refused);
    expect(await store.list()).toEqual([]);
    expect(await readFile(join(moved, "feedback.json"), "utf8")).toBe(record);
  });

  it("opens a project reached through a link", async () => {
    const link = join(outside, "folder", "project");
    await linkFolder(root, link);
    const store = await openFeedbackStore(link);
    stores.push(store);
    const item = await store.create(plainDraft);
    expect((await store.get(item.id)).id).toBe(item.id);
  });

  // Linking a file needs a privilege on Windows.
  it.skipIf(process.platform === "win32")("keeps control runs across a restart when the log is linked inside the project", async () => {
    const { directory, tmpDirectory } = iterbarPaths(root);
    const target = join(root, "run-history.jsonl");
    await mkdir(directory);
    await writeFile(target, "");
    await symlink(target, join(directory, CONTROL_RUNS_FILE));
    const store = await open();
    const log = new ControlRunLog(directory, tmpDirectory, { projectRoot: root, assertHeld: () => store.assertHeld() });
    const entry = await log.append({ pageUrl: "http://localhost:5173/", controlId: "seed.urgent", ok: true, agent: "agent-a" });
    await log.close();
    await store.close();
    await open();
    const reopened = new ControlRunLog(directory, tmpDirectory, { projectRoot: root });
    expect(await reopened.list()).toEqual([entry]);
    expect(await readFile(target, "utf8")).toBe(`${JSON.stringify(entry)}\n`);
  });

  it.skipIf(process.platform === "win32").each(["outside", "missing"] as const)(
    "refuses to open a store whose run log links to a target that is %s",
    async (kind) => {
      const { directory } = iterbarPaths(root);
      await mkdir(directory);
      const target = kind === "outside" ? join(outside, "keep.txt") : join(outside, "missing.jsonl");
      await symlink(target, join(directory, CONTROL_RUNS_FILE));
      await expect(open()).rejects.toMatchObject(refused);
      await expectOutsideUntouched();
    },
  );

  it.skipIf(process.platform === "win32").each(["before", "after"] as const)(
    "recreates an in-project run log whose target disappears %s opening the store",
    async (removed) => {
      const { directory, tmpDirectory } = iterbarPaths(root);
      const vault = join(root, "vault");
      const target = join(vault, "runs.jsonl");
      const file = join(directory, CONTROL_RUNS_FILE);
      await mkdir(directory);
      await mkdir(vault);
      await writeFile(target, "");
      await symlink("runs.jsonl", join(vault, "latest"));
      await symlink("../vault/latest", file);

      if (removed === "before") await rm(target);
      const store = await open();
      if (removed === "after") await rm(target);
      const onError = vi.fn();
      const log = new ControlRunLog(directory, tmpDirectory, { projectRoot: root, onError, assertHeld: () => store.assertHeld() });
      const run = await log.append({ pageUrl: "http://localhost:5173/", controlId: "seed.urgent", ok: true, agent: "agent-a" });
      await log.close();
      expect(onError).not.toHaveBeenCalled();
      expect(await readFile(target, "utf8")).toBe(`${JSON.stringify(run)}\n`);
      expect(await new ControlRunLog(directory, tmpDirectory, { projectRoot: root }).list()).toEqual([run]);
    },
  );

  it.skipIf(process.platform === "win32").each(["outside", "missing parent", "loop", "invalid path text"] as const)(
    "refuses a dangling run log with an unsafe target (%s)",
    async (kind) => {
      const { directory } = iterbarPaths(root);
      const file = join(directory, CONTROL_RUNS_FILE);
      await mkdir(directory);
      await linkFolder(join(outside, "folder"), join(root, "redirect"));
      const target = {
        outside: "../redirect/../never-created.jsonl",
        "missing parent": "../missing/runs.jsonl",
        loop: CONTROL_RUNS_FILE,
        "invalid path text": Buffer.from([0xff]),
      }[kind];
      await symlink(target, file);

      await expect(open()).rejects.toMatchObject(refused);
      await expectOutsideUntouched();
      expect(await readdir(root)).toEqual([".iterbar", "redirect"]);
    },
  );

  it.skipIf(process.platform === "win32").each(["before", "after"] as const)(
    "recreates a run log in the project root when its target disappears %s opening",
    async (removed) => {
      const { directory, tmpDirectory } = iterbarPaths(root);
      const target = join(root, "runs.jsonl");
      await mkdir(directory);
      await writeFile(target, "");
      await symlink("../runs.jsonl", join(directory, CONTROL_RUNS_FILE));
      if (removed === "before") await rm(target);
      const store = await open();
      if (removed === "after") await rm(target);

      const item = await store.create(plainDraft);
      const log = new ControlRunLog(directory, tmpDirectory, { projectRoot: root, assertHeld: () => store.assertHeld() });
      const run = await log.append({ pageUrl: item.pageUrl, controlId: "seed.urgent", ok: true, agent: "agent-a" });
      expect(await readFile(target, "utf8")).toBe(`${JSON.stringify(run)}\n`);
      await log.close();
    },
  );

  it("reports a refused run log link before its first read", async () => {
    const { directory, tmpDirectory } = (await open()).paths;
    await linkFolder(root, join(directory, CONTROL_RUNS_FILE));
    const onError = vi.fn();
    const log = new ControlRunLog(directory, tmpDirectory, { projectRoot: root, onError });
    expect(await log.list()).toEqual([]);
    expect(onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(refused));
  });

  it("refuses to read records after the feedback folder became a link", async () => {
    const store = await open();
    const item = await store.create(plainDraft);
    const moved = join(root, "moved-feedback");
    await rename(store.paths.feedbackDirectory, moved);
    await linkFolder(moved, store.paths.feedbackDirectory);
    await expect(store.get(item.id)).rejects.toMatchObject(refused);
    await expect(store.list()).rejects.toMatchObject(refused);
  });

  it.skipIf(process.platform === "win32")("refuses a linked attachment file", async () => {
    const store = await open();
    const item = await store.create(plainDraft, { screenshot: PNG });
    const attachment = item.screenshot!;
    const path = attachmentPath(root, item.id, attachment);
    const moved = join(root, "moved-screenshot.png");
    await rename(path, moved);
    await symlink(moved, path);
    await expect(store.readAttachment(item.id, attachment.id)).rejects.toMatchObject(refused);
  });

  it.skipIf(process.platform === "win32")("does not append control runs through a linked file", async () => {
    const { directory, tmpDirectory } = iterbarPaths(root);
    await mkdir(tmpDirectory, { recursive: true });
    await symlink(join(outside, "keep.txt"), join(directory, CONTROL_RUNS_FILE));
    const reported: unknown[] = [];
    const log = new ControlRunLog(directory, tmpDirectory, { onError: (error) => reported.push(error) });
    await log.append({ pageUrl: "http://localhost:5173/", controlId: "seed.urgent", ok: true, agent: "agent-a" });
    expect(reported).toMatchObject([refused, refused]);
    await expectOutsideUntouched();
  });
});
