import { chmod, lstat, mkdir, readdir, readFile, readlink, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { threadSchema, type Thread } from "../protocol.js";
import type { CorruptThread } from "../responses.js";
import { errorMessage, iterationError } from "./errors.js";
import { KeyedQueue, readJsonFile, replaceFile } from "./files.js";

const ID = /^[a-z0-9][a-z0-9_-]{5,63}$/;

/** True for a string in the protocol's id format, which is also safe as a file name. */
export function isId(value: string): boolean {
  return ID.test(value);
}

export interface ThreadList {
  /** Newest `updatedAt` first. */
  readonly threads: Thread[];
  readonly corrupt: CorruptThread[];
}

/**
 * Threads on disk, one folder each:
 *
 *     <dataDirectory>/threads/<threadId>/thread.json
 *     <dataDirectory>/threads/<threadId>/attachments/<attachmentId>.png
 *
 * The daemon is the only writer. Threads are returned as stored, `resumeToken` included: the service strips it
 * before anything leaves the daemon. Only the owner's account may read them: files are 0600 and folders 0700, and
 * those of an earlier version are made so when the store is opened.
 */
export interface ThreadStore {
  readonly directory: string;
  list(): Promise<ThreadList>;
  /** The thread, or `null` when there is none or its file cannot be read as a thread. */
  get(threadId: string): Promise<Thread | null>;
  /** Writes a new thread. */
  create(thread: Thread): Promise<Thread>;
  /**
   * Reads, changes and writes a thread while no other change to it runs. Returning the thread it was given
   * writes nothing. Answers `thread_not_found` for a thread that is not there.
   */
  update(threadId: string, change: (thread: Thread) => Thread | Promise<Thread>): Promise<Thread>;
  /**
   * Removes a thread and its attachments; false when there was none. `before` is called with the thread while no
   * other change to it runs, and the thread stays when it throws: a check made there still holds when the thread goes.
   */
  delete(threadId: string, before?: (thread: Thread) => void | Promise<void>): Promise<boolean>;
  attachmentPath(threadId: string, attachmentId: string): string;
  writeAttachment(threadId: string, attachmentId: string, data: Uint8Array): Promise<void>;
  readAttachment(threadId: string, attachmentId: string): Promise<Buffer | null>;
}

function missing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** Refuses a `threads` folder that is a link to where another account can write: it could change what the agent is told. */
export async function checkLink(folder: string, unsafe?: (path: string, writable: boolean) => Error): Promise<void> {
  if (!unsafe && !(await lstat(folder).catch(() => null))?.isSymbolicLink()) return;
  // Who can write to a folder on the way, also to one that only holds a next link, can lead it elsewhere,
  // except where only owners may move things (sticky).
  const rest = unsafe ? resolve(folder).split("/") : [resolve(folder)];
  for (let at = "/", links = 0; rest.length > 0 && links < 40;) {
    const path = resolve(at, rest.shift()!);
    const found = await lstat(path).catch(() => null);
    if (!found) return;
    const link = found.isSymbolicLink() ? await readlink(path) : null;
    const open = link === null && (found.mode & 0o022) !== 0 && (rest.length === 0 || (found.mode & 0o1000) === 0);
    if ((unsafe || links > 0) && (open || (found.uid !== 0 && found.uid !== process.getuid?.()))) {
      if (unsafe) throw unsafe(path, open);
      throw iterationError("invalid_request", `Threads are not kept in ${folder}: it is a link to a folder that other accounts can write to. Take that right away, or replace the link with a folder.`);
    }
    if (link !== null) rest.unshift(...(isAbsolute(link) ? link : `${dirname(path)}/${link}`).split("/"));
    [at, links] = link === null ? [path, links] : ["/", links + 1];
  }
}

/** Takes what is in a folder, and the folder, away from other accounts. Links are left as they are. */
async function makePrivate(folder: string): Promise<void> {
  if (!(await lstat(folder)).isDirectory()) return;
  await chmod(folder, 0o700);
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) await makePrivate(path).catch(() => undefined);
    else if (entry.isFile()) await chmod(path, 0o600).catch(() => undefined);
  }
}

export function createThreadStore(dataDirectory: string): ThreadStore {
  const directory = join(dataDirectory, "threads");
  const queue = new KeyedQueue();
  // One that is not there, or is not the owner's to change, stays as it is.
  const opened = checkLink(directory).then(() => makePrivate(directory).catch(() => undefined));
  opened.catch(() => undefined); // Whoever uses the store is told.
  const threadDirectory = (threadId: string) => join(directory, threadId);
  const threadFile = (threadId: string) => join(threadDirectory(threadId), "thread.json");
  const attachmentPath = (threadId: string, attachmentId: string) => join(threadDirectory(threadId), "attachments", `${attachmentId}.png`);

  /** The thread in a folder, `null` when the folder holds none, or the reason its file is not a thread. */
  async function read(threadId: string): Promise<Thread | null | CorruptThread> {
    let json: unknown;
    await opened;
    try {
      json = await readJsonFile(threadFile(threadId));
    } catch (error) {
      if (missing(error)) return null;
      return { threadId, message: errorMessage(error) };
    }
    if (json === undefined) return null;
    const parsed = threadSchema.safeParse(json);
    if (!parsed.success) return { threadId, message: parsed.error.issues[0]?.message ?? "The file is not a thread" };
    if (parsed.data.id !== threadId) return { threadId, message: "The thread's id does not match its folder" };
    return parsed.data;
  }

  const isThread = (value: Thread | null | CorruptThread): value is Thread => value !== null && "schemaVersion" in value;

  async function write(thread: Thread): Promise<Thread> {
    const valid = threadSchema.parse(thread);
    await mkdir(threadDirectory(valid.id), { recursive: true, mode: 0o700 });
    await replaceFile(threadFile(valid.id), `${JSON.stringify(valid, null, 2)}\n`);
    return valid;
  }

  return {
    directory,
    attachmentPath,

    async list() {
      let names: string[];
      await opened;
      try {
        names = (await readdir(directory, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
      } catch (error) {
        if (missing(error)) return { threads: [], corrupt: [] };
        throw error;
      }
      const threads: Thread[] = [];
      const corrupt: CorruptThread[] = [];
      for (const result of await Promise.all(names.filter(isId).map(read))) {
        if (isThread(result)) threads.push(result);
        else if (result) corrupt.push(result);
      }
      threads.sort((left, right) => (left.updatedAt < right.updatedAt ? 1 : left.updatedAt > right.updatedAt ? -1 : left.id < right.id ? -1 : 1));
      corrupt.sort((left, right) => (left.threadId < right.threadId ? -1 : 1));
      return { threads, corrupt };
    },

    async get(threadId) {
      if (!isId(threadId)) return null;
      const result = await read(threadId);
      return isThread(result) ? result : null;
    },

    create(thread) {
      if (!isId(thread.id)) throw iterationError("invalid_request", "The thread id is not valid");
      return queue.run(thread.id, async () => {
        if (await read(thread.id)) throw iterationError("invalid_request", "A thread with this id already exists");
        return write(thread);
      });
    },

    update(threadId, change) {
      const notFound = () => iterationError("thread_not_found", "There is no such thread");
      if (!isId(threadId)) return Promise.reject(notFound());
      return queue.run(threadId, async () => {
        const current = await read(threadId);
        if (!isThread(current)) throw notFound();
        const next = await change(current);
        return next === current ? current : write({ ...next, id: threadId });
      });
    },

    delete(threadId, before) {
      if (!isId(threadId)) return Promise.resolve(false);
      return queue.run(threadId, async () => {
        const current = await read(threadId);
        if (before && isThread(current)) await before(current);
        await rm(threadDirectory(threadId), { recursive: true, force: true });
        return current !== null;
      });
    },

    async writeAttachment(threadId, attachmentId, data) {
      if (!isId(threadId) || !isId(attachmentId)) throw iterationError("invalid_request", "The attachment id is not valid");
      const path = attachmentPath(threadId, attachmentId);
      await opened;
      await mkdir(join(threadDirectory(threadId), "attachments"), { recursive: true, mode: 0o700 });
      await replaceFile(path, data);
    },

    async readAttachment(threadId, attachmentId) {
      if (!isId(threadId) || !isId(attachmentId)) return null;
      await opened;
      try {
        return await readFile(attachmentPath(threadId, attachmentId));
      } catch (error) {
        if (missing(error)) return null;
        throw error;
      }
    },
  };
}
