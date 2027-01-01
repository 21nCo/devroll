import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream, createWriteStream, fstatSync, linkSync, lstatSync, renameSync } from "node:fs";
import { chmod, copyFile, link, lstat, mkdir, mkdtemp, open, readlink, realpath, rename, rm, rmdir, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { finished, pipeline } from "node:stream/promises";
import { z } from "zod";
import { isId } from "./store.js";

export const DEFAULT_CHECKPOINT_REF_PREFIX = "refs/devroll/checkpoints/";
export const DEFAULT_KEPT_CHECKPOINTS = 20;

const GIT_TIMEOUT_MS = 120_000;
const GIT_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
/** Paths given to one Git command, well under any argument length limit. */
const PATHS_PER_COMMAND = 200;
/** Under the ref prefix, the folder of the checkpoints taken when a turn ends. Too short to be a turn id. */
const AFTER_FOLDER = "after/";
const ABSENT_MODE = "000000";
const EXECUTABLE_MODE = "100755";
const SYMLINK_MODE = "120000";
/** A repository inside the project folder, which Git records as one entry and a checkpoint cannot put back. */
const NESTED_REPOSITORY_MODE = "160000";
/** Checkpoints that say what they are. Those from before have a "before" record only, or a pair that says nothing. */
const CHECKPOINT_FORMAT = 2;
/** The longest list of paths a checkpoint names one by one; a longer one is recorded as "all". */
const MAX_LISTED_CHARACTERS = 64_000;
/** The same for each list that names more than the paths of one turn. */
const MAX_LONG_LIST_CHARACTERS = 1_000_000;

/** What is in a file. Anything that is not a regular file throws: reading a named pipe could wait for ever. */
async function contentsOf(file: string): Promise<Buffer> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!(await handle.stat()).isFile()) throw new Error("Not a regular file");
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

const isTaken = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "EEXIST";
/** Puts a file, or a link, where nothing stands; false when something does. It keeps who may read it. */
async function putNew(from: string, to: string): Promise<boolean> {
  try {
    if ((await lstat(from)).isSymbolicLink()) await symlink(await readlink(from), to);
    // Another disk, or one that knows no second names, gets a copy, which does not overwrite either.
    else await link(from, to).catch((error: unknown) => (isTaken(error) ? Promise.reject(error) : copyFile(from, to, constants.COPYFILE_EXCL)));
    return true;
  } catch (error) {
    if (isTaken(error)) return false;
    throw error;
  }
}

/** A list as a checkpoint records it: not known when it is too long. */
const listable = <T>(list: T[]): T[] | undefined => (JSON.stringify(list).length <= MAX_LONG_LIST_CHARACTERS ? list : undefined);

export interface CheckpointOptions {
  /** A directory inside a Git work tree. Only this directory is recorded and restored, not the rest of the work tree. */
  readonly projectRoot: string;
  /**
   * Ends with `/`. A turn's checkpoint is the ref `<refPrefix><turnId>`, the project folder before the turn, and
   * `<refPrefix>after/<turnId>`, the folder when the turn ended.
   */
  readonly refPrefix?: string;
  /**
   * How many turns of this project folder keep their checkpoint; those of older turns are deleted when a new one is
   * taken. Checkpoints of other project folders in the same repository, or of its other work trees, are not counted
   * and never deleted from here.
   */
  readonly keep?: number;
  /**
   * Folders left out of every checkpoint, such as the daemon's own data: restoring a checkpoint must not roll
   * back the threads that record the turn.
   */
  readonly exclude?: readonly string[];
  /** Told the turns whose checkpoints were deleted to make room for a newer one: they can no longer be undone. */
  readonly onExpired?: (turnIds: readonly string[]) => void;
}

/** What a restore did. Paths are relative to the top of the work tree. */
export interface CheckpointRestore {
  /** Paths that were put back as they were before the turn: rewritten, made again or removed. */
  readonly restored: string[];
  /** Paths the turn changed that could not be verified or safely restored. */
  readonly skipped: string[];
  /**
   * Paths left as they are because somebody else may have changed them while the turn ran: another agent's turn, or
   * the owner, where the agent's tools did not report the change. Empty when the caller asked for these too.
   */
  readonly ambiguous: string[];
  /** True for a checkpoint without a record of the turn's end: the whole project folder was put back. */
  readonly wholeFolder: boolean;
}

/** A turn that ran while another did. `startedFirst`: it was running already when the other one started. */
export interface OverlappingTurn {
  readonly turnId: string;
  readonly startedFirst: boolean;
}

/** The paths a restore leaves for the caller to agree to; `agreed` turns it round: every path but those. */
type Unsure = "all" | readonly string[] | { readonly agreed: readonly string[] };

/** What the caller of a restore has agreed to beyond the turn's own changes. */
export interface RestoreConfirmation {
  /** Put the whole project folder back, for a checkpoint without a record of the turn's end. */
  readonly wholeFolder?: boolean;
  /** Also put back the paths somebody else may have changed: all, or only these. */
  readonly ambiguous?: boolean | readonly string[];
}

/**
 * What the agent's own tools said about one file of a turn, and how the file looked at those moments. The objects are
 * Git's ids of its stored and on-disk contents, joined with a colon; null where there was no file.
 */
export interface ReportedFile {
  /** Relative to the top of the work tree. */
  readonly path: string;
  /** Before the first reported change. */
  first: string | null;
  /** After the last reported change. */
  last: string | null;
  /** A reported change went through. */
  written: boolean;
  /** Between the reported changes the file stayed as the tool before had left it. */
  steady: boolean;
}

/** One change between two trees. A side without the path has the mode `ABSENT_MODE`. */
interface Change {
  readonly path: string;
  readonly was: Entry;
  readonly now: Entry;
}

/** A path with the mode and the object Git has for it. */
interface Entry {
  readonly mode: string;
  readonly object: string;
  readonly path: string;
  /** The id of the file's bytes as they are on disk, where Git stores it changed (line endings, a filter of the owner's). */
  readonly raw?: string | undefined;
}

/**
 * What a checkpoint commit says about itself, as JSON on a line below its subject. A part that cannot be read counts as
 * not known: then no file is removed, a deleted one comes back for its owner only, and a change is asked about.
 */
const checkpointMetaSchema = z.object({
  format: z.number(),
  // On a "before" record: the project folder, the paths Git ignored (a folder without what is in it), and unusual modes.
  project: z.string().optional(),
  ignored: z.array(z.string()).optional().catch(undefined),
  modes: z.array(z.tuple([z.string(), z.number().int().min(0).max(0o777)])).optional().catch(undefined),
  // When it was taken, in milliseconds: a folder younger than that was made since.
  takenAt: z.number().optional().catch(undefined),
  // `Entry.raw` of files in the "after" record.
  raw: z.array(z.tuple([z.string(), z.string()])).optional().catch(undefined),
  rawDropped: z.literal(true).optional().catch(undefined),
  ambiguous: z.union([z.literal("all"), z.array(z.string())]).optional().catch("all"),
});
type CheckpointMeta = z.infer<typeof checkpointMetaSchema>;

/** The work tree a checkpoint is taken of, and where the project is in it. */
interface WorkTree {
  /** The top of the work tree, as Git names it. */
  readonly top: string;
  /** The project folder relative to the top, with `/`; empty for the top itself. */
  readonly project: string;
  /** The folders left out, relative to the top. */
  readonly excluded: readonly string[];
  /** Names this project folder among the checkpoints of the repository. */
  readonly key: string;
}

export interface Checkpoints {
  /**
   * Records the project folder as it is before a turn, ignored files left out. False when the project is not in
   * a Git work tree or Git is not installed; a turn runs all the same, without an undo.
   */
  take(turnId: string): Promise<boolean>;
  /**
   * Records the project folder as it is when the turn ends. The paths that differ between the two records are
   * the turn's changes, and the only ones `restore` touches. False when there is no checkpoint of the turn or
   * the record could not be made.
   *
   * `overlapping` names the turns that ran while this one did. A path that changed while two turns could both
   * write is recorded as ambiguous: nothing tells which of them changed it. On success, `onChanges` tells
   * whether any path in the project changed, independently of what the agent's tools reported.
   *
   * `reported` is what the agent's tools said they changed. A path is the turn's own only when those changes account
   * for all of the difference; any other is recorded as ambiguous. Left out, every change counts as the turn's.
   */
  finish(turnId: string, overlapping?: readonly OverlappingTurn[], onChanges?: (changed: boolean) => void, reported?: readonly ReportedFile[]): Promise<boolean>;
  /**
   * How a file looks now, for a `ReportedFile`; its contents are read before anything else is awaited. `null` for a
   * file outside the work tree or one that cannot be read.
   */
  look(file: string): Promise<{ readonly path: string; readonly object: string | null } | null>;
  /**
   * What `restore` would put back: `"turn"` for the turn's own changes, `"folder"` for the whole project folder
   * (a checkpoint taken before the end of turns was recorded), `"incomplete"` for a checkpoint whose record of the
   * turn's end is missing and which cannot be restored, `null` when there is no such checkpoint.
   */
  scope(turnId: string): Promise<"turn" | "folder" | "incomplete" | null>;
  /**
   * Undoes the turn's changes. A path the turn changed is put back as it was before the turn only while it is
   * still exactly as the turn left it: one that was changed again since is left alone and listed as skipped, and
   * no other path is touched. Each file is checked once more as it is taken away, so one that is saved while the
   * undo runs stays.
   *
   * The turn's changes are what changed in the project folder between its start and its end. Of those, what the
   * agent's tools did not report, and what changed while another turn of this daemon ran as well, is left alone and
   * listed as ambiguous, unless `confirmed.ambiguous` is set. A file Git ignored before the turn is never removed.
   *
   * A checkpoint without a record of the turn's end puts the whole project folder back instead, and only with
   * `confirmed.wholeFolder`: every path that differs from it is restored. Files made since stay, listed as skipped.
   * `null` when there is no checkpoint that can be restored.
   *
   * `running` names the turns that are under way. What the undo writes is not theirs, so it is taken out of what
   * they will be seen to have changed: undoing one of them later does not bring this turn's changes back.
   */
  restore(turnId: string, running?: readonly string[], confirmed?: RestoreConfirmation): Promise<CheckpointRestore | null>;
  /** Deletes a turn's checkpoint; one that is not there is ignored. */
  drop(turnId: string): Promise<void>;
  /** The turns of this project folder that have a checkpoint, newest first. */
  list(): Promise<string[]>;
}

/** The environment Git runs in: the daemon's, without anything that points it at another repository or index. */
function gitEnvironment(indexFile?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of Object.keys(env)) {
    if (name.startsWith("GIT_")) delete env[name];
  }
  return {
    ...env,
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    // A checkpoint commit needs an identity even where the owner has set none.
    GIT_AUTHOR_NAME: "Devroll checkpoint",
    GIT_AUTHOR_EMAIL: "checkpoint@devroll.invalid",
    GIT_COMMITTER_NAME: "Devroll checkpoint",
    GIT_COMMITTER_EMAIL: "checkpoint@devroll.invalid",
    ...(indexFile === undefined ? {} : { GIT_INDEX_FILE: indexFile }),
  };
}

/** Runs Git with an argument list, never through a shell, and returns what it printed. */
function git(cwd: string, args: readonly string[], indexFile?: string, input?: string | Uint8Array): Promise<string> {
  return new Promise((resolveOutput, reject) => {
    const child = execFile(
      "git",
      // Hooks and the file system monitor are the owner's programs; a checkpoint runs none of them.
      ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args],
      { cwd, env: gitEnvironment(indexFile), timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_OUTPUT_BYTES, windowsHide: true },
      (error, stdout) => (error ? reject(error) : resolveOutput(stdout)),
    );
    if (input === undefined) return;
    // Git's own exit says what went wrong when it stops reading.
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(input);
  });
}

/**
 * True when Git ran and said no, or is not installed. Anything else (a Git that was stopped or timed out) says
 * nothing about what is there, and is not read as "there is none".
 */
function answeredNo(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "number" || code === "ENOENT";
}

/** The folder with every symbolic link on the way to it resolved, as Git names the top of a work tree; it need not exist. */
async function canonical(folder: string): Promise<string> {
  const path = resolve(folder);
  try {
    return await realpath(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(await canonical(parent), basename(path));
  }
}

/** A folder as Git names it, relative to the top of the work tree: empty for the top itself, `null` for a folder outside it. */
function inTree(top: string, folder: string): string | null {
  const path = relative(top, folder);
  // A folder may be called "..prototype": only ".." itself, or a path that begins with it, leads out.
  return path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path) ? null : path.split(sep).join("/");
}

function parseMeta(message: string): CheckpointMeta | null {
  for (const line of message.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      const meta = checkpointMetaSchema.safeParse(JSON.parse(line));
      if (meta.success) return meta.data;
    } catch {
      // Not a line of ours.
    }
  }
  return null;
}

const commitMessage = (subject: string, meta: Omit<CheckpointMeta, "format">): string =>
  `${subject}\n\n${JSON.stringify({ format: CHECKPOINT_FORMAT, ...meta })}`;

const within = (folder: string, path: string): boolean => path === folder || path.startsWith(`${folder}/`);

/** The id Git gives contents stored as they are, in the repository's hash (told by the length of one of its ids). */
function blobHash(byteLength: number, like: string) {
  return createHash(like.length === 64 ? "sha256" : "sha1").update(`blob ${byteLength}\0`);
}

/**
 * Checkpoints of a Git work tree, kept as commits under their own ref namespace: one before each turn and one
 * when it ends. They are built with a temporary index file, so the owner's index, stash, branches and HEAD are
 * never touched.
 */
export function createCheckpoints(options: CheckpointOptions): Checkpoints {
  const refPrefix = options.refPrefix ?? DEFAULT_CHECKPOINT_REF_PREFIX;
  if (!/^refs\/[A-Za-z0-9._/-]+\/$/.test(refPrefix) || refPrefix.includes("..") || refPrefix.includes("//")) {
    throw new Error(`A checkpoint ref prefix must look like "refs/<name>/": ${JSON.stringify(refPrefix)}`);
  }
  const keep = Math.max(1, options.keep ?? DEFAULT_KEPT_CHECKPOINTS);
  const refOf = (turnId: string): string => {
    if (!isId(turnId)) throw new Error("A checkpoint is named by a turn id");
    return `${refPrefix}${turnId}`;
  };
  const afterRefOf = (turnId: string): string => refOf(turnId).replace(refPrefix, `${refPrefix}${AFTER_FOLDER}`);
  const startIds = new Map<string, Map<string, string>>();

  let tail: Promise<unknown> = Promise.resolve();
  /**
   * One checkpoint operation at a time. A record taken half-way through an undo would count what the undo wrote
   * as a turn's own change.
   */
  function alone<T>(run: () => Promise<T>): Promise<T> {
    const result = tail.then(run, run);
    tail = result.catch(() => undefined);
    return result;
  }

  /** Where the project is in its work tree, or `null` outside one. */
  async function workTree(): Promise<WorkTree | null> {
    let top: string;
    try {
      top = (await git(options.projectRoot, ["rev-parse", "--show-toplevel"])).replace(/\r?\n$/, "");
    } catch (error) {
      if (answeredNo(error)) return null;
      throw error;
    }
    if (!isAbsolute(top)) return null;
    const project = inTree(top, await canonical(options.projectRoot));
    // Not below the top Git named: there is nothing here that could be recorded or put back safely.
    if (project === null) return null;
    const excluded: string[] = [];
    for (const folder of options.exclude ?? []) {
      const path = inTree(top, await canonical(folder));
      if (path !== null && path !== "") excluded.push(path);
    }
    return { top, project, excluded, key: createHash("sha256").update(`${top}\0${project}`).digest("hex").slice(0, 16) };
  }

  /** The project directory as a path list entry, relative to the top of the work tree. */
  const scopeOf = (tree: WorkTree): string => (tree.project === "" ? "." : `:(literal)${tree.project}`);

  /** True for a path a restore may write: inside the project folder and in none of the folders left out. */
  const managedPaths = (tree: WorkTree): ((path: string) => boolean) => {
    return (path) => (tree.project === "" || within(tree.project, path)) && !tree.excluded.some((folder) => within(folder, path));
  };

  async function isIgnored(top: string, path: string): Promise<boolean> {
    try {
      await git(top, ["check-ignore", "--quiet", "--", path]);
      return true;
    } catch {
      return false;
    }
  }

  /** Writes the work tree as it is now into Git's object store and returns the tree's id. */
  async function snapshot(tree: WorkTree, scratch: string): Promise<string> {
    const { top } = tree;
    const indexFile = join(scratch, "index");
    // Starting from a copy of the owner's index keeps its file timestamps, so only changed files are read again.
    const ownIndex = (await git(top, ["rev-parse", "--git-path", "index"])).replace(/\r?\n$/, "");
    await copyFile(resolve(top, ownIndex), indexFile).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    });
    const excluded: string[] = [];
    for (const path of tree.excluded) {
      // Git refuses a path list that names an ignored folder, and an ignored folder is left out anyway.
      if (await isIgnored(top, path)) continue;
      excluded.push(`:(exclude,literal)${path}`);
    }
    await git(top, ["add", "--all", "--", scopeOf(tree), ...excluded], indexFile);
    return (await git(top, ["write-tree"], indexFile)).trim();
  }

  /** What Git ignores in the project folder, a folder that is ignored whole by itself; undefined when that cannot be recorded. */
  async function ignoredPaths(tree: WorkTree): Promise<string[] | undefined> {
    const lines = await git(tree.top, ["status", "--porcelain=v1", "-z", "--no-renames", "--ignored=matching", "--untracked-files=all", "--", scopeOf(tree)]).catch(() => null);
    const paths = lines?.split("\0").filter((line) => line.startsWith("!! ")).map((line) => line.slice(3).replace(/\/$/, ""));
    return paths && listable(paths);
  }

  async function withScratch<T>(run: (scratch: string) => Promise<T>): Promise<T> {
    const scratch = await mkdtemp(join(tmpdir(), "devroll-checkpoint-"));
    try {
      return await run(scratch);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }

  /** The turns of this project folder that have a checkpoint, newest first. */
  async function list(tree: WorkTree): Promise<string[]> {
    const refs = await git(tree.top, ["for-each-ref", "--sort=-creatordate", "--format=%(refname)%09%(contents:body)", refPrefix]);
    const turnIds: string[] = [];
    for (const line of refs.split("\n")) {
      if (!line.startsWith(refPrefix)) continue;
      const tab = line.indexOf("\t");
      // A turn is counted once, by the checkpoint taken before it.
      const turnId = line.slice(refPrefix.length, tab === -1 ? undefined : tab);
      if (!isId(turnId)) continue;
      const project = tab === -1 ? undefined : parseMeta(line.slice(tab + 1))?.project;
      // A checkpoint that names no project folder is from before they did, and is counted with every folder's.
      if (project === undefined || project === tree.key) turnIds.push(turnId);
    }
    return turnIds;
  }

  /**
   * Deletes both checkpoints of a turn, the one from before it first: what is left when the second cannot be
   * deleted is then never a checkpoint without its end, which would read as one of the whole folder.
   */
  async function remove(top: string, turnId: string): Promise<void> {
    await git(top, ["update-ref", "-d", `${refPrefix}${turnId}`]);
    await git(top, ["update-ref", "-d", `${refPrefix}${AFTER_FOLDER}${turnId}`]).catch(() => undefined);
  }

  async function treeOf(top: string, ref: string): Promise<string | null> {
    try {
      return (await git(top, ["rev-parse", "--verify", "--quiet", `${ref}^{tree}`])).trim() || null;
    } catch (error) {
      if (answeredNo(error)) return null;
      throw error;
    }
  }

  /** The message of a checkpoint commit, subject and all. */
  async function messageOf(top: string, ref: string): Promise<string> {
    const commit = await git(top, ["cat-file", "commit", ref]);
    const at = commit.indexOf("\n\n");
    return at === -1 ? "" : commit.slice(at + 2);
  }

  /** What a checkpoint says about itself; `null` for one from before they did. */
  const metaOf = async (top: string, ref: string): Promise<CheckpointMeta | null> => parseMeta(await messageOf(top, ref));

  async function commit(top: string, ref: string, tree: string, message: string): Promise<void> {
    const made = (await git(top, ["commit-tree", tree, "-F", "-"], undefined, message)).trim();
    await git(top, ["update-ref", ref, made]);
  }

  /** The folder below which emptied folders are removed: the project folder, never above it. */
  const floorOf = (tree: WorkTree): string => (tree.project === "" ? tree.top : resolve(tree.top, tree.project));

  /** Removes the folders a deleted file leaves empty, up to the project folder. */
  async function removeEmptyParents(tree: WorkTree, file: string): Promise<void> {
    const floor = floorOf(tree);
    for (let directory = dirname(file); directory.startsWith(`${floor}${sep}`); directory = dirname(directory)) {
      try {
        await rmdir(directory);
      } catch {
        return;
      }
    }
  }

  /** What differs in the project folder between two trees. */
  async function changesBetween(tree: WorkTree, from: string, to: string): Promise<Change[]> {
    const fields = (await git(tree.top, ["diff-tree", "-r", "-z", "--no-renames", "--raw", from, to, "--", scopeOf(tree)])).split("\0");
    const changes: Change[] = [];
    // Each change is ":<mode before> <mode after> <object before> <object after> <status>", then the path.
    for (let index = 0; index + 1 < fields.length; index += 2) {
      const [modeBefore = "", modeAfter = "", objectBefore = "", objectAfter = ""] = (fields[index] ?? "").slice(1).split(" ");
      const path = fields[index + 1];
      if (path) changes.push({ path, was: { mode: modeBefore, object: objectBefore, path }, now: { mode: modeAfter, object: objectAfter, path } });
    }
    return changes;
  }

  /** The paths in the project folder that differ between two trees. */
  const differing = async (tree: WorkTree, from: string, to: string): Promise<Set<string>> =>
    new Set((await changesBetween(tree, from, to)).map(({ path }) => path));

  /** True for a path at or below a repository inside the project: what such a folder holds is not recorded. */
  function inNestedRepository(changes: readonly Change[]): (path: string) => boolean {
    const folders = changes.filter(({ was, now }) => was.mode === NESTED_REPOSITORY_MODE || now.mode === NESTED_REPOSITORY_MODE).map(({ path }) => path);
    return (path) => folders.some((folder) => within(folder, path));
  }

  /** The paths of a turn whose difference is not all accounted for by what the agent's tools reported. */
  function unreportedPaths(changes: readonly Change[], reported: readonly ReportedFile[], start: ReadonlyMap<string, string> | undefined, after: CheckpointMeta["raw"]): string[] {
    const files = new Map(reported.map((file) => [file.path, file]));
    const end = new Map(after);
    const id = ({ mode, object, path }: Entry, raw: ReadonlyMap<string, string>) => mode === ABSENT_MODE ? null : `${object}:${raw.get(path) ?? object}`;
    return changes.filter(({ path, was, now }) => {
      const file = files.get(path);
      const modeKept = was.mode === now.mode || was.mode === ABSENT_MODE || now.mode === ABSENT_MODE;
      return !(start && file?.written && file.steady && modeKept && id(was, start) === file.first && id(now, end) === file.last);
    }).map(({ path }) => path);
  }

  /**
   * The paths of a turn that another turn may have changed. Two turns can both write from the later of their
   * starts to the earlier of their ends; without a record of the other turn at one of those, that is all of this turn.
   */
  async function ambiguousPaths(tree: WorkTree, before: string, after: string, overlapping: readonly OverlappingTurn[]): Promise<"all" | string[]> {
    if (overlapping.length === 0 || before === after) return [];
    const own = await differing(tree, before, after);
    const found = new Set<string>();
    for (const other of overlapping) {
      if (!isId(other.turnId)) return "all";
      const from = other.startedFirst ? before : await treeOf(tree.top, `${refPrefix}${other.turnId}`) ?? before;
      const to = await treeOf(tree.top, `${refPrefix}${AFTER_FOLDER}${other.turnId}`) ?? after;
      if (from === before && to === after) return "all";
      for (const path of await differing(tree, from, to)) {
        if (own.has(path)) found.add(path);
      }
    }
    return [...found];
  }

  /**
   * True when writing the file would take something else away: a folder in its place, or a file where one of its
   * folders must be, is not the turn's.
   */
  async function inTheWay(top: string, path: string): Promise<boolean> {
    const file = resolve(top, path);
    if ((await lstat(file).catch(() => null))?.isDirectory()) return true;
    for (let directory = dirname(file); directory.startsWith(`${top}${sep}`); directory = dirname(directory)) {
      const found = await lstat(directory).catch(() => null);
      if (found && !found.isDirectory()) return true;
    }
    return false;
  }

  /** The id of a regular file's bytes as they are on disk, in the hash of the id `like`. */
  async function rawId(file: string, like: string): Promise<string> {
    const hash = blobHash((await lstat(file)).size, like);
    const stream = createReadStream(file, { flags: (constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW) as never });
    stream.once("open", (fd) => { if (!fstatSync(fd).isFile()) stream.destroy(new Error("Not a regular file")); });
    await finished(stream.on("data", (chunk) => hash.update(chunk)), { cleanup: true });
    return hash.digest("hex");
  }

  /** `Entry.raw` of the files a turn left, for those whose bytes are not what Git stores. A file that cannot be read gets an id no file has. */
  async function rawIds(top: string, changes: readonly Pick<Change, "path" | "now">[], batchSize = 1): Promise<Array<[string, string]>> {
    const found: Array<[string, string]> = [];
    for (let offset = 0; offset < changes.length; offset += batchSize) {
      const batch = changes.slice(offset, offset + batchSize).filter(({ now }) => now.mode.startsWith("100"));
      const ids = await Promise.all(batch.map(({ path, now }) => rawId(resolve(top, path), now.object).catch(() => "unread")));
      for (const [index, { path, now }] of batch.entries()) if (ids[index] !== now.object) found.push([path, ids[index]!]);
    }
    return found;
  }

  /** The modes of files, and of the folders they are in, that are not the usual ones. */
  async function modesOf(tree: WorkTree, paths: readonly string[]): Promise<Array<[string, number]>> {
    const all = new Set(paths);
    for (const path of paths) for (let at = path.lastIndexOf("/"); at > 0 && !all.has(path.slice(0, at)); at = path.lastIndexOf("/", at - 1)) all.add(path.slice(0, at));
    const modes = await Promise.all([...all].filter(managedPaths(tree)).map(async (path): Promise<[string, number]> => {
      const found = await lstat(resolve(tree.top, path)).catch(() => null);
      return [path, !found ? 0o700 : found.isSymbolicLink() ? 0o755 : found.mode & 0o777];
    }));
    return modes.filter(([path, mode]) => mode !== 0o755 && (mode !== 0o644 || !paths.includes(path)));
  }

  /** True when the file at `file` is what the turn left as `expected`: a link to the same place, or the same bytes. */
  async function holds(file: string, expected: Entry): Promise<boolean> {
    const found = await lstat(file).catch(() => null);
    if (!found) return false;
    try {
      if (expected.mode === SYMLINK_MODE) {
        if (!found.isSymbolicLink()) return false;
        const target = await readlink(file, { encoding: "buffer" });
        return blobHash(target.byteLength, expected.object).update(target).digest("hex") === expected.object;
      }
      return found.isFile() && await rawId(file, expected.object) === (expected.raw ?? expected.object);
    } catch {
      return false;
    }
  }

  /**
   * Takes files out of the work tree one at a time, each into a folder beside Git's own data, and only keeps a
   * file out that turns out to be what was expected. A file somebody saved since the work tree was last read is
   * put back where it was, so nothing is deleted or overwritten that was not seen first. When that fails, the folder
   * stays with the file in it.
   */
  async function withHold<T>(top: string, run: (hold: { take(expected: Entry): Promise<boolean>; giveBack(path: string): Promise<void> }) => Promise<T>): Promise<T> {
    const gitDirectory = (await git(top, ["rev-parse", "--absolute-git-dir"])).replace(/\r?\n$/, "");
    const directory = await mkdtemp(join(gitDirectory, "devroll-undo-"));
    const held = new Map<string, string>();
    let keepFolder = false;
    /** Puts a file back unless something newer stands there by now: the newest write is the one that stays. */
    const putBack = async (from: string, file: string): Promise<void> => {
      try {
        await mkdir(dirname(file), { recursive: true });
        await putNew(from, file);
      } catch (error) {
        keepFolder = true;
        throw error;
      }
    };
    try {
      return await run({
        async take(expected) {
          const file = resolve(top, expected.path);
          // Looked at again right here: a folder on the way that became a link leads out of the project.
          if (await inTheWay(top, expected.path) || !await lstat(file).catch(() => null)) return false;
          const away = join(directory, String(held.size));
          try {
            await rename(file, away);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EXDEV") return false;
            // Git's data is on another disk than the work tree: the file is checked beside where it was.
            const near = `${file}.${randomUUID()}.held`;
            if (!await rename(file, near).then(() => true, () => false)) return false;
            const same = await holds(near, expected) && await putNew(near, away).catch(() => false);
            if (same) held.set(expected.path, away);
            else await putBack(near, file);
            await rm(near, { force: true });
            return same;
          }
          if (await holds(away, expected)) {
            held.set(expected.path, away);
            return true;
          }
          await putBack(away, file);
          return false;
        },
        async giveBack(path) {
          const away = held.get(path);
          if (away !== undefined) await putBack(away, resolve(top, path)).catch(() => undefined);
        },
      });
    } finally {
      if (!keepFolder) await rm(directory, { recursive: true, force: true });
    }
  }

  /** Writes entries of a tree into the folder `staged`. */
  async function stage(top: string, tree: string, entries: readonly Entry[], scratch: string, staged: string): Promise<void> {
    const indexFile = join(scratch, "checkpoint-index");
    await git(top, ["read-tree", tree], indexFile);
    for (let start = 0; start < entries.length; start += PATHS_PER_COMMAND) {
      const paths = entries.slice(start, start + PATHS_PER_COMMAND).map(({ path }) => path);
      await git(top, ["checkout-index", `--prefix=${staged}/`, "--force", "--", ...paths], indexFile);
    }
  }

  /**
   * Opens the folders of an undone path that were made anew since the checkpoint no further than those before them,
   * since the turn may have deleted a private one; to the owner only when that is not known. An older folder stays as it
   * is, since its owner may share it, and so does one that may not be closed or is not known to be from before.
   */
  async function closeFolders(
    tree: WorkTree, path: string, fromBefore: boolean, modes: ReadonlyMap<string, number> | null, takenAt = Infinity,
  ): Promise<void> {
    if (await inTheWay(tree.top, path)) return; // Through a link this would reach a folder elsewhere.
    for (let at = path.indexOf("/"); at !== -1; at = path.indexOf("/", at + 1)) {
      const folder = path.slice(0, at);
      const noted = modes?.get(folder);
      if (!managedPaths(tree)(folder) || !(fromBefore || noted !== undefined)) continue;
      const found = await lstat(resolve(tree.top, folder)).catch(() => null);
      if (!found || found.birthtimeMs < takenAt) continue;
      const mode = found.mode;
      const most = (noted ?? (modes ? 0o755 : 0)) | 0o700;
      if ((mode & 0o777 & ~most) !== 0) await chmod(resolve(tree.top, folder), mode & (0o7000 | most)).catch(() => undefined);
    }
  }

  /** Puts a staged file and its folders where nothing stands, with the modes from before; for the owner only when those are not known. */
  async function place(top: string, was: Entry, staged: string, modes: ReadonlyMap<string, number> | null): Promise<boolean> {
    const [from, usual, most] = [join(staged, was.path), was.mode === EXECUTABLE_MODE ? 0o755 : 0o644, was.mode === EXECUTABLE_MODE ? 0o777 : 0o666];
    try {
      if (was.mode !== SYMLINK_MODE) await chmod(from, (modes ? modes.get(was.path) ?? usual : 0o700) & most);
      for (let at = was.path.indexOf("/"); at !== -1; at = was.path.indexOf("/", at + 1)) {
        const mode = modes ? modes.get(was.path.slice(0, at)) ?? 0o755 : 0o700;
        await mkdir(resolve(top, was.path.slice(0, at)), mode | 0o700).catch((error: unknown) => (isTaken(error) ? undefined : Promise.reject(error)));
      }
      return await putNew(from, resolve(top, was.path));
    } catch {
      return false;
    }
  }

  /**
   * Puts the earlier file where the turn's file is without a moment in which the path is missing: the earlier
   * content is staged beside it, and takes the path in the same breath as the file there is moved aside. The file
   * being replaced is first given a second name and checked under it. What was moved aside has to be that very file,
   * not written to since; anything else is a save, and goes back.
   * null means this path must take the slower verified hold (a symlink, or a file system without hard links).
   */
  async function replace(top: string, was: Entry, left: Entry, staged: string, modes: ReadonlyMap<string, number> | null): Promise<boolean | null> {
    if (was.mode === SYMLINK_MODE || left.mode === SYMLINK_MODE) return null;
    const file = resolve(top, was.path);
    const temp = join(dirname(file), `.devroll-undo-${randomUUID()}.tmp`);
    const held = `${temp}.held`;
    try {
      // Nobody else may read it before it is known who could read the file.
      await pipeline(createReadStream(join(staged, was.path)), createWriteStream(temp, { flags: "wx", mode: 0o600 }));
      await link(file, held);
      const checked = await lstat(held);
      if (!await holds(held, left)) return false;
      // Git records no more of a mode than whether the file can be run; who may read it is as the file has it,
      // and nobody who could not before the turn: a tool that writes a new file in its place opens it to others.
      const most = modes ? modes.get(was.path) ?? 0o755 : 0o700;
      const readers = checked.mode & most & 0o666;
      await chmod(temp, was.mode === EXECUTABLE_MODE ? readers | (((readers & 0o444) >> 2) & most) : readers);
      const away = `${temp}.away`;
      const placed = lstatSync(temp);
      let done = false;
      renameSync(file, away);
      try {
        done = lstatSync(away).ino === checked.ino;
        if (done) linkSync(temp, file);
      } catch {
        done = false; // Somebody saved in between, and that stays; or the file goes back.
      }
      if (!done) await putNew(away, file);
      else if (!await holds(away, left)) {
        done = false; // Written to since it was checked: that save comes back, unless a newer one stands there.
        const now = lstatSync(file);
        if (now.ino === placed.ino && now.size === placed.size && now.mtimeMs === placed.mtimeMs) renameSync(away, file);
      }
      await rm(away, { force: true });
      return done;
    } catch {
      return null;
    } finally {
      await rm(temp, { force: true });
      await rm(held, { force: true });
    }
  }

  /**
   * Rewrites the "before" checkpoint of a turn that is under way so that it holds the paths an undo just wrote as
   * the undo left them. They then differ at the end of that turn only if somebody changed them again.
   */
  async function carryInto(tree: WorkTree, turnId: string, removed: readonly string[], written: readonly Entry[], scratch: string): Promise<void> {
    if (!isId(turnId)) return;
    const { top } = tree;
    const ref = `${refPrefix}${turnId}`;
    // A turn whose end is recorded is over.
    if (await treeOf(top, ref) === null || await treeOf(top, `${refPrefix}${AFTER_FOLDER}${turnId}`) !== null) return;
    const indexFile = join(scratch, `index-${turnId}`);
    await git(top, ["read-tree", ref], indexFile);
    for (let start = 0; start < removed.length; start += PATHS_PER_COMMAND) {
      await git(top, ["update-index", "--force-remove", "--", ...removed.slice(start, start + PATHS_PER_COMMAND)], indexFile);
    }
    for (let start = 0; start < written.length; start += PATHS_PER_COMMAND) {
      const entries = written.slice(start, start + PATHS_PER_COMMAND).flatMap(({ mode, object, path }) => ["--cacheinfo", mode, object, path]);
      await git(top, ["update-index", "--add", "--replace", ...entries], indexFile);
    }
    const message = await messageOf(top, ref);
    const meta = parseMeta(message);
    const modes = meta?.modes && listable([...meta.modes, ...await modesOf(tree, written.map(({ path }) => path))]);
    await commit(top, ref, (await git(top, ["write-tree"], indexFile)).trim(), meta ? commitMessage(message.split("\n")[0]!, { ...meta, modes }) : message);
    const raw = startIds.get(turnId);
    if (!raw) return;
    for (const path of [...removed, ...written.map(({ path }) => path)]) raw.delete(path);
    for (const [path, id] of await rawIds(top, written.map((now) => ({ path: now.path, now })))) raw.set(path, id);
  }

  /** Puts back the paths that differ between `before` and `after`, each only while it is still as in `after`. */
  async function restoreTurn(
    tree: WorkTree, before: string, after: string, { ignored, modes, takenAt }: Partial<CheckpointMeta>,
    { raw, rawDropped }: Pick<CheckpointMeta, "raw" | "rawDropped">, unsure: Unsure, running: readonly string[], scratch: string,
  ): Promise<CheckpointRestore> {
    const { top } = tree;
    const restored: string[] = [];
    const skipped: string[] = [];
    const ambiguous: string[] = [];
    if (before !== after) {
      const current = await snapshot(tree, scratch);
      const turn = await changesBetween(tree, before, after);
      const nested = inNestedRepository(turn);
      const rawOf = new Map(raw);
      // Without a list of what was ignored, any file that seems new may have been there.
      const wasThere = (path: string) => ignored === undefined || ignored.some((folder) => within(folder, path));
      const changedSince = await differing(tree, after, current);
      const notAsBefore = await differing(tree, before, current);
      const managed = managedPaths(tree);
      const asks = (path: string) => unsure === "all" || ("agreed" in unsure ? !unsure.agreed.includes(path) : unsure.includes(path));
      const made: Entry[] = [];
      const lost: Array<{ readonly was: Entry; readonly left: Entry }> = [];
      for (const { path, was, now } of turn) {
        const left = { ...now, raw: rawOf.get(path) };
        if (!managed(path)) continue;
        // Somebody already put it back as it was.
        if (!notAsBefore.has(path)) continue;
        const unverified = left.raw === "unread" || (rawDropped && now.mode.startsWith("100") && left.raw === undefined);
        if (unverified || changedSince.has(path) || nested(path) || (was.mode === ABSENT_MODE && wasThere(path))) skipped.push(path);
        else if (asks(path)) ambiguous.push(path);
        else if (was.mode === ABSENT_MODE) made.push(left);
        else lost.push({ was, left });
      }

      await withHold(top, async (hold) => {
        // Files the turn made go first: one may stand where a folder has to come back, or the other way round.
        const removed: string[] = [];
        for (const left of made) {
          if (await hold.take(left)) {
            await removeEmptyParents(tree, resolve(top, left.path));
            removed.push(left.path);
          } else skipped.push(left.path);
        }
        const written: Entry[] = [];
        const staged = join(scratch, "restored");
        const known = modes ? new Map(modes) : null;
        await stage(top, before, lost.map(({ was }) => was), scratch, staged);
        for (const { path } of made) await closeFolders(tree, path, false, known, takenAt);
        for (const { was } of lost) await closeFolders(tree, was.path, true, known, takenAt);
        for (const { was, left } of lost) {
          // Where the turn deleted a file, nothing may stand now: the work tree as it was read leaves out ignored
          // files, and one of those may have been made there since. Anything else must still be what the turn left.
          let done = await inTheWay(top, was.path) ? false : left.mode === ABSENT_MODE ? null : await replace(top, was, left, staged, known);
          if (done === null) {
            done = (left.mode === ABSENT_MODE || await hold.take(left)) && await place(top, was, staged, known);
            if (!done) await hold.giveBack(was.path);
          }
          if (done) written.push(was);
          else skipped.push(was.path);
        }
        restored.push(...removed, ...written.map(({ path }) => path));
        if (restored.length > 0) {
          // Best effort: without it, undoing that turn later would bring back what was just undone.
          for (const turnId of running) await carryInto(tree, turnId, removed, written, scratch).catch(() => undefined);
        }
      });
    }
    return { restored: restored.sort(), skipped: skipped.sort(), ambiguous: ambiguous.sort(), wholeFolder: false };
  }

  return {
    async take(turnId) {
      const ref = refOf(turnId);
      return alone(async () => {
        let tree: WorkTree;
        try {
          const found = await workTree();
          if (found === null) return false;
          tree = found;
          const ignored = await ignoredPaths(found);
          startIds.set(turnId, await withScratch(async (scratch) => {
            const before = await snapshot(found, scratch);
            const paths = (await git(found.top, ["ls-tree", "-r", "-z", "--name-only", "--full-tree", before])).split("\0");
            const modes = listable(await modesOf(found, paths.filter(Boolean)));
            const empty = (await git(found.top, ["hash-object", "-t", "tree", "--stdin"], undefined, "")).trim();
            const raw = new Map(await rawIds(found.top, await changesBetween(found, empty, before), 64));
            await commit(found.top, ref, before, commitMessage(`Checkpoint before turn ${turnId}`, { project: found.key, ignored, modes, takenAt: Date.now() }));
            return raw;
          }));
        } catch {
          return false;
        }
        try {
          // Sorted by date to the second, so the checkpoint just taken is kept by name.
          const expired = (await list(tree)).filter((id) => id !== turnId).slice(keep - 1);
          for (const id of expired) await remove(tree.top, id);
          if (expired.length > 0) options.onExpired?.(expired);
        } catch {
          // The checkpoint is taken; older ones go when the next one is.
        }
        return true;
      });
    },

    async look(file) {
      const contents = await contentsOf(resolve(options.projectRoot, file)).catch((error: unknown) => ((error as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined));
      const tree = contents === undefined ? null : await workTree();
      const path = tree && inTree(tree.top, await canonical(resolve(options.projectRoot, file)));
      if (contents === undefined || !tree || !path) return null;
      const object = contents && (await git(tree.top, ["hash-object", "--stdin", `--path=${path}`], undefined, contents)).trim();
      return { path, object: contents && object ? `${object}:${blobHash(contents.byteLength, object).update(contents).digest("hex")}` : null };
    },

    async finish(turnId, overlapping = [], onChanges, reported) {
      const ref = refOf(turnId);
      const afterRef = afterRefOf(turnId);
      return alone(async () => {
        const start = startIds.get(turnId);
        startIds.delete(turnId);
        try {
          const tree = await workTree();
          if (tree === null) return false;
          const before = await treeOf(tree.top, ref);
          if (before === null) return false;
          await withScratch(async (scratch) => {
            const after = await snapshot(tree, scratch);
            // The index also contains paths outside this project. Only count paths an undo manages.
            if (onChanges) onChanges(before !== after && [...await differing(tree, before, after)].some(managedPaths(tree)));
            const shared = await ambiguousPaths(tree, before, after, overlapping);
            const changes = await changesBetween(tree, before, after);
            const raw = await rawIds(tree.top, changes);
            const unreported = reported ? unreportedPaths(changes, reported, start, raw) : [];
            const listed = shared === "all" ? shared : [...new Set([...shared, ...unreported])].sort();
            const ambiguous = JSON.stringify(listed).length > MAX_LISTED_CHARACTERS ? "all" : listed;
            const listedRaw = listable(raw);
            const meta = { ...(listedRaw === undefined ? { rawDropped: true as const } : { raw: listedRaw }), ...(ambiguous.length > 0 ? { ambiguous } : {}) };
            await commit(tree.top, afterRef, after, commitMessage(`Checkpoint after turn ${turnId}`, meta));
          });
          // Newer turns may have pushed this one out of the kept checkpoints meanwhile.
          if (await treeOf(tree.top, ref) !== null) return true;
          await git(tree.top, ["update-ref", "-d", afterRef]);
          return false;
        } catch {
          return false;
        }
      });
    },

    async scope(turnId) {
      const ref = refOf(turnId);
      const tree = await workTree();
      if (tree === null || await treeOf(tree.top, ref) === null) return null;
      if (await treeOf(tree.top, afterRefOf(turnId)) !== null) return "turn";
      // Only a checkpoint that says nothing about itself is from before the end of turns was recorded.
      return await metaOf(tree.top, ref) === null ? "folder" : "incomplete";
    },

    async restore(turnId, running = [], confirmed = {}) {
      const ref = refOf(turnId);
      const afterRef = afterRefOf(turnId);
      return alone(async () => {
        const tree = await workTree();
        if (tree === null) return null;
        const before = await treeOf(tree.top, ref);
        if (before === null) return null;
        const after = await treeOf(tree.top, afterRef);
        if (after === null) {
          // The record of the turn's end is missing or cannot be read: nothing says what the turn changed.
          if (await metaOf(tree.top, ref) !== null) return null;
          if (confirmed.wholeFolder !== true) throw new Error("This checkpoint can only put the whole project folder back, which was not asked for");
          return withScratch(async (scratch) => {
            // All that changed since goes back. Nothing says what was ignored then, so no file is removed.
            const now = await snapshot(tree, scratch);
            const raw = await rawIds(tree.top, await changesBetween(tree, before, now));
            return { ...await restoreTurn(tree, before, now, {}, { raw }, [], [], scratch), wholeFolder: true };
          });
        }
        const end = await metaOf(tree.top, afterRef);
        // Without a record of the bytes the turn left, a save that differs only in line endings would not show.
        const unsure: Unsure = confirmed.ambiguous === true ? []
          : confirmed.ambiguous ? { agreed: confirmed.ambiguous }
          : end?.raw ? end.ambiguous ?? [] : "all";
        const start = await metaOf(tree.top, ref) ?? {};
        return withScratch((scratch) => restoreTurn(tree, before, after, start, end ?? {}, unsure, running, scratch));
      });
    },

    async drop(turnId) {
      refOf(turnId);
      await alone(async () => {
        startIds.delete(turnId);
        const tree = await workTree();
        if (tree !== null) await remove(tree.top, turnId).catch(() => undefined);
      });
    },

    async list() {
      const tree = await workTree();
      return tree === null ? [] : list(tree);
    },
  };
}
