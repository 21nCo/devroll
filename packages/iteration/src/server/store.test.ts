import { chmod, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Thread } from "../protocol.js";
import { createThreadStore, type ThreadStore } from "./store.js";
import { cleanUp, temporaryDirectory } from "./test-support.js";

let dataDirectory: string;
let store: ThreadStore;

beforeEach(async () => {
  dataDirectory = await temporaryDirectory("store");
  store = createThreadStore(dataDirectory);
});

afterEach(cleanUp);

function thread(id: string, changes: Partial<Thread> = {}): Thread {
  return {
    schemaVersion: 1, id, kind: "chat", title: "", status: "open", anchor: null, choice: null, messages: [], agent: null,
    resumeToken: null, claim: null, lastTurnId: null, createdAt: "2026-03-01T10:00:00.000Z", updatedAt: "2026-03-01T10:00:00.000Z",
    ...changes,
  };
}

describe("thread store", () => {
  it("writes a thread to its own folder and reads it back", async () => {
    await store.create(thread("thread-one", { title: "First", resumeToken: "resume-1" }));
    expect(JSON.parse(await readFile(join(dataDirectory, "threads", "thread-one", "thread.json"), "utf8"))).toMatchObject({ id: "thread-one", title: "First" });
    expect(await store.get("thread-one")).toEqual(thread("thread-one", { title: "First", resumeToken: "resume-1" }));
    expect(await store.get("thread-two")).toBeNull();
    // Nothing of the write is left beside the file.
    expect(await readdir(join(dataDirectory, "threads", "thread-one"))).toEqual(["thread.json"]);
  });

  it("lists threads with the newest change first", async () => {
    await store.create(thread("thread-old", { updatedAt: "2026-03-01T10:00:00.000Z" }));
    await store.create(thread("thread-new", { updatedAt: "2026-03-03T10:00:00.000Z" }));
    await store.create(thread("thread-mid", { updatedAt: "2026-03-02T10:00:00.000Z" }));
    const { threads, corrupt } = await store.list();
    expect(threads.map(({ id }) => id)).toEqual(["thread-new", "thread-mid", "thread-old"]);
    expect(corrupt).toEqual([]);
  });

  it("lists nothing before the first thread", async () => {
    expect(await store.list()).toEqual({ threads: [], corrupt: [] });
  });

  it("skips and reports a thread it cannot read, and keeps the rest", async () => {
    await store.create(thread("thread-good"));
    for (const [id, contents] of [
      ["thread-notjson", "{"],
      ["thread-notthread", JSON.stringify({ id: "thread-notthread" })],
      ["thread-wrongid", JSON.stringify(thread("thread-other"))],
    ] as const) {
      await mkdir(join(dataDirectory, "threads", id));
      await writeFile(join(dataDirectory, "threads", id, "thread.json"), contents);
    }
    // Neither a folder without a thread nor a name that is not an id is a thread.
    await mkdir(join(dataDirectory, "threads", "thread-empty"));
    await mkdir(join(dataDirectory, "threads", "Not An Id"));

    const { threads, corrupt } = await store.list();
    expect(threads.map(({ id }) => id)).toEqual(["thread-good"]);
    expect(corrupt.map(({ threadId }) => threadId)).toEqual(["thread-notjson", "thread-notthread", "thread-wrongid"]);
    expect(await store.get("thread-notjson")).toBeNull();
    await expect(store.update("thread-notjson", (current) => ({ ...current, title: "x" }))).rejects.toMatchObject({ code: "thread_not_found" });
  });

  it("changes a thread under its lock, one change at a time", async () => {
    await store.create(thread("thread-one"));
    const order: string[] = [];
    const slow = store.update("thread-one", async (current) => {
      order.push("slow starts");
      await new Promise((resolve) => setTimeout(resolve, 30));
      order.push("slow ends");
      return { ...current, title: `${current.title}a` };
    });
    const fast = store.update("thread-one", (current) => {
      order.push("fast");
      return { ...current, title: `${current.title}b` };
    });
    await Promise.all([slow, fast]);
    expect(order).toEqual(["slow starts", "slow ends", "fast"]);
    expect((await store.get("thread-one"))?.title).toBe("ab");
  });

  it("lets the next change run after one that failed, and writes nothing for it", async () => {
    await store.create(thread("thread-one"));
    await expect(store.update("thread-one", () => { throw new Error("refused"); })).rejects.toThrow("refused");
    await expect(store.update("thread-one", (current) => ({ ...current, title: "x".repeat(201) }))).rejects.toThrow();
    expect((await store.update("thread-one", (current) => ({ ...current, title: "kept" }))).title).toBe("kept");
  });

  it("deletes a thread only after a check made under its lock, where no change can come between the two", async () => {
    await store.create(thread("thread-one"));
    await expect(store.delete("thread-one", () => { throw new Error("still in use"); })).rejects.toThrow("still in use");
    expect((await store.get("thread-one"))?.id).toBe("thread-one");

    const order: string[] = [];
    const deleted = store.delete("thread-one", async (current) => {
      order.push(`checks ${current.id}`);
      await new Promise((resolve) => setTimeout(resolve, 30));
      order.push("check ends");
    });
    // Queued while the check runs: it finds the thread gone, not a thread about to go.
    const late = store.update("thread-one", (current) => {
      order.push("change");
      return { ...current, title: "too late" };
    });
    expect(await deleted).toBe(true);
    await expect(late).rejects.toMatchObject({ code: "thread_not_found" });
    expect(order).toEqual(["checks thread-one", "check ends"]);
    expect(await store.delete("thread-one", () => { throw new Error("not called for a thread that is not there"); })).toBe(false);
  });

  it("answers thread_not_found for a thread that is not there or an id that is not one", async () => {
    await expect(store.update("thread-none", (current) => current)).rejects.toMatchObject({ status: 404, code: "thread_not_found" });
    await expect(store.update("../escape", (current) => current)).rejects.toMatchObject({ code: "thread_not_found" });
    expect(await store.get("../escape")).toBeNull();
    expect(await store.delete("../escape")).toBe(false);
  });

  it("refuses a second thread with the same id", async () => {
    await store.create(thread("thread-one"));
    await expect(store.create(thread("thread-one"))).rejects.toMatchObject({ code: "invalid_request" });
  });

  it("stores attachments beside the thread and removes them with it", async () => {
    await store.create(thread("thread-one"));
    await store.writeAttachment("thread-one", "attach-one", Buffer.from("image"));
    expect(store.attachmentPath("thread-one", "attach-one")).toBe(join(dataDirectory, "threads", "thread-one", "attachments", "attach-one.png"));
    expect((await store.readAttachment("thread-one", "attach-one"))?.toString()).toBe("image");
    expect(await store.readAttachment("thread-one", "attach-two")).toBeNull();
    expect(await store.readAttachment("thread-one", "../thread")).toBeNull();
    await expect(store.writeAttachment("thread-one", "../escape", Buffer.from("x"))).rejects.toMatchObject({ code: "invalid_request" });

    expect(await store.delete("thread-one")).toBe(true);
    expect(await store.delete("thread-one")).toBe(false);
    expect(await store.get("thread-one")).toBeNull();
    expect(await readdir(join(dataDirectory, "threads"))).toEqual([]);
  });

  it("keeps threads and screenshots to the owner's account, also those from before", async () => {
    const mode = async (...path: string[]) => ((await stat(join(dataDirectory, ...path))).mode & 0o777).toString(8);
    const modes = async () => [
      await mode("threads"), await mode("threads", "thread-one"), await mode("threads", "thread-one", "thread.json"),
      await mode("threads", "thread-one", "attachments"), await mode("threads", "thread-one", "attachments", "attach-one.png"),
    ];
    await store.create(thread("thread-one", { resumeToken: "resume-1" }));
    await store.writeAttachment("thread-one", "attach-one", Buffer.from("image"));
    expect(await modes()).toEqual(["700", "700", "600", "700", "600"]);

    for (const folder of ["threads", "threads/thread-one", "threads/thread-one/attachments"]) await chmod(join(dataDirectory, folder), 0o755);
    for (const file of ["thread.json", "attachments/attach-one.png"]) await chmod(join(dataDirectory, "threads/thread-one", file), 0o644);
    // What a link leads to is not the store's to change.
    await writeFile(join(dataDirectory, "elsewhere.txt"), "");
    await chmod(join(dataDirectory, "elsewhere.txt"), 0o644);
    await symlink(join(dataDirectory, "elsewhere.txt"), join(dataDirectory, "threads/thread-one/linked.txt"));
    expect(await createThreadStore(dataDirectory).get("thread-one")).not.toBeNull();
    expect(await modes()).toEqual(["700", "700", "600", "700", "600"]);
    expect(await mode("elsewhere.txt")).toBe("644");
  });

  it("changes nothing behind a threads folder that is itself a link", async () => {
    const elsewhere = join(dataDirectory, "elsewhere");
    await mkdir(elsewhere);
    await writeFile(join(elsewhere, "file.txt"), "");
    await chmod(elsewhere, 0o755);
    await chmod(join(elsewhere, "file.txt"), 0o644);
    await symlink(elsewhere, join(dataDirectory, "threads"));
    expect((await createThreadStore(dataDirectory).list()).threads).toEqual([]);
    expect((await stat(elsewhere)).mode & 0o777).toBe(0o755);
    expect((await stat(join(elsewhere, "file.txt"))).mode & 0o777).toBe(0o644);
  });

  it("refuses a threads folder that is a link to where other accounts can write", async () => {
    for (const open of ["shared", "shared/private"]) {
      await rm(join(dataDirectory, "threads"), { force: true });
      const elsewhere = join(dataDirectory, "shared/private");
      await mkdir(elsewhere, { recursive: true });
      await chmod(join(dataDirectory, "shared"), 0o755);
      await chmod(join(dataDirectory, open), 0o777);
      await symlink(elsewhere, join(dataDirectory, "threads"));
      const linked = createThreadStore(dataDirectory);
      const refused = /link to a folder that other accounts can write to/;
      await expect(linked.list()).rejects.toThrow(refused);
      await expect(linked.create(thread("thread-one"))).rejects.toThrow(refused);
      await expect(linked.writeAttachment("thread-one", "attach-one", Buffer.from("image"))).rejects.toThrow(refused);
      await expect(linked.readAttachment("thread-one", "attach-one")).rejects.toThrow(refused);
      expect(await readdir(elsewhere)).toEqual([]);
    }
  });

  it("refuses a threads folder that leads through a link other accounts can replace, and takes one that does not", async () => {
    await mkdir(join(dataDirectory, "own"), { mode: 0o755 });
    await mkdir(join(dataDirectory, "shared"));
    await symlink("../own", join(dataDirectory, "shared/link"));
    await symlink("shared/link", join(dataDirectory, "threads"));
    await chmod(join(dataDirectory, "shared"), 0o755);
    expect(await createThreadStore(dataDirectory).list()).toEqual({ threads: [], corrupt: [] });
    await chmod(join(dataDirectory, "shared"), 0o777);
    await expect(createThreadStore(dataDirectory).list()).rejects.toThrow(/link to a folder that other accounts can write to/);
  });
});
