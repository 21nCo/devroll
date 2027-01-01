import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, rm } from "node:fs/promises";
import { dirname, extname, join, relative, resolve } from "node:path";
import { DATA_DIRECTORY, frameIdSchema, type Frame, type PromoteRequest, type WriteFrameRequest } from "../contract.js";
import { DesignplaneFileError, errnoCode } from "./errors.js";
import { defaultExtension, describeFrame, framePathFromId, parseFramePath, type FrameExtension, type FrameFramework } from "./frames.js";
import { scanImports } from "./imports.js";
import { isInside, normaliseFramesDirectory, realPathOfNearest, refuseSymlink, resolveInside, toPosix, writeFileAtomic } from "./paths.js";

const EXTENSIONS: readonly FrameExtension[] = ["svelte", "tsx", "jsx"];

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

interface ExistingFrame {
  readonly extension: FrameExtension;
  readonly absolutePath: string;
  readonly relativePath: string;
}

function checkedId(id: string): string {
  const parsed = frameIdSchema.safeParse(id);
  if (!parsed.success) throw new DesignplaneFileError("invalid_request", `${JSON.stringify(id)} is not a frame id. A frame id is <screen>/<name>, for example landing/hero.`);
  return parsed.data;
}

/** The absolute path of frame `id` with `extension`, confirmed to stay inside the frames directory. */
async function framePath(projectRoot: string, framesDirectory: string, id: string, extension: FrameExtension): Promise<{ absolutePath: string; relativePath: string }> {
  const relativePath = framePathFromId(id, extension);
  const framesRoot = await resolveInside(projectRoot, framesDirectory, "frames directory");
  const absolutePath = await resolveInside(projectRoot, `${framesDirectory}/${relativePath}`, "frame path");
  // A screen folder that is a link to another place, even inside the project, is not part of the frames directory.
  if (!isInside(await realPathOfNearest(framesRoot), await realPathOfNearest(dirname(absolutePath)))) {
    throw new DesignplaneFileError("invalid_path", "The frame path leaves the frames directory.");
  }
  await refuseSymlink(absolutePath, "frame file");
  return { absolutePath, relativePath };
}

async function existingFrames(projectRoot: string, framesDirectory: string, id: string): Promise<ExistingFrame[]> {
  const found: ExistingFrame[] = [];
  for (const extension of EXTENSIONS) {
    const path = await framePath(projectRoot, framesDirectory, id, extension);
    try {
      if ((await lstat(path.absolutePath)).isFile()) found.push({ extension, ...path });
    } catch (error) {
      if (errnoCode(error) !== "ENOENT" && errnoCode(error) !== "ENOTDIR") throw error;
    }
  }
  return found;
}

/**
 * The one file that provides frame `id`, or none. Two files with the same id (`hero.frame.tsx` beside
 * `hero.frame.jsx`) are refused: a change would be checked against one of them and remove the other.
 */
function onlyFrame(framesDirectory: string, id: string, existing: readonly ExistingFrame[]): ExistingFrame | undefined {
  if (existing.length > 1) {
    const files = existing.map((file) => `${framesDirectory}/${file.relativePath}`).join(" and ");
    throw new DesignplaneFileError("conflict", `Frame ${id} is provided by more than one file: ${files}. Delete or rename all but one, then try again.`);
  }
  return existing[0];
}

const changes = new Map<string, Promise<unknown>>();

/**
 * Runs the changes to one frame one at a time in this process, so that a check (the frame's SHA-256, that it is
 * there) still holds when the change it guards is made. The daemon is a project's one writer through these functions;
 * an editor that saves a frame file is not held back, and `promoteFrame` looks at the file again for that.
 */
function oneAtATime<T>(projectRoot: string, framesDirectory: string, id: string, change: () => Promise<T>): Promise<T> {
  const key = JSON.stringify([projectRoot, framesDirectory, id]);
  const result = (changes.get(key) ?? Promise.resolve()).then(change, change);
  const tail = result.catch(() => undefined);
  changes.set(key, tail);
  void tail.then(() => {
    if (changes.get(key) === tail) changes.delete(key);
  });
  return result;
}

function frameOf(framesDirectory: string, relativePath: string, source: string): Frame {
  const parsed = parseFramePath(relativePath);
  if (!parsed) throw new DesignplaneFileError("invalid_request", `${relativePath} is not a frame file name.`);
  return describeFrame(framesDirectory, parsed, source);
}

/** React when the source reads like a module with a default export or JSX imports; Svelte otherwise. */
function guessFramework(source: string): FrameFramework {
  return /\bexport\s+default\b|from\s+["']react["']/.test(source) && !/<script[\s>]/.test(source) ? "react" : "svelte";
}

export interface ReadFrameResult {
  readonly frame: Frame;
  readonly source: string;
  readonly sha256: string;
}

/** Reads frame `id`. Throws `not_found` when no file provides it. */
export async function readFrame(projectRoot: string, framesDirectory: string | undefined, id: string): Promise<ReadFrameResult> {
  const directory = normaliseFramesDirectory(framesDirectory);
  const [existing] = await existingFrames(projectRoot, directory, checkedId(id));
  if (!existing) throw new DesignplaneFileError("not_found", `There is no frame ${id}.`);
  const source = await readFile(existing.absolutePath, "utf8");
  return { frame: frameOf(directory, existing.relativePath, source), source, sha256: sha256Hex(source) };
}

export interface WriteFrameResult {
  readonly frame: Frame;
  readonly created: boolean;
  readonly sha256: string;
}

/**
 * Creates or replaces a frame file inside the frames directory. `expectedSha256` guards against overwriting someone
 * else's change: `"absent"` requires that the frame does not exist yet, any other value must equal the current
 * file's SHA-256, and a mismatch is a `conflict`. The framework comes from the request, else from the existing file,
 * else from the source. A file of the other framework that provided the same id is removed. Changes to one frame
 * run one at a time, so of two writes with the same `expectedSha256` the second is a `conflict`.
 */
export async function writeFrame(projectRoot: string, framesDirectory: string | undefined, request: WriteFrameRequest): Promise<WriteFrameResult> {
  const directory = normaliseFramesDirectory(framesDirectory);
  const id = checkedId(request.id);
  return oneAtATime(projectRoot, directory, id, () => writeFrameNow(projectRoot, directory, id, request));
}

async function writeFrameNow(projectRoot: string, directory: string, id: string, request: WriteFrameRequest): Promise<WriteFrameResult> {
  const current = onlyFrame(directory, id, await existingFrames(projectRoot, directory, id));
  const alreadyThere = () => new DesignplaneFileError("exists", `Frame ${id} already exists. Read it and pass its sha256 as expectedSha256 to replace it.`);

  if (request.expectedSha256 !== undefined) {
    if (request.expectedSha256 === "absent") {
      if (current) throw alreadyThere();
    } else if (!current) {
      throw new DesignplaneFileError("conflict", `Frame ${id} no longer exists, so it does not match expectedSha256.`);
    } else if (sha256Hex(await readFile(current.absolutePath)) !== request.expectedSha256) {
      throw new DesignplaneFileError("conflict", `Frame ${id} changed since it was read. Read it again before writing.`);
    }
  }

  const framework = request.framework ?? (current ? frameOf(directory, current.relativePath, "").framework : guessFramework(request.source));
  const extension = current && frameOf(directory, current.relativePath, "").framework === framework ? current.extension : defaultExtension(framework);
  const target = await framePath(projectRoot, directory, id, extension);
  await mkdir(dirname(target.absolutePath), { recursive: true });
  // The folder may have been created through a link since the check above.
  await resolveInside(projectRoot, `${directory}/${target.relativePath}`, "frame path");
  try {
    // A frame that must be absent is made without replacing a file another process made since the look above.
    await writeFileAtomic(target.absolutePath, request.source, { exclusive: request.expectedSha256 === "absent" });
  } catch (error) {
    if (request.expectedSha256 === "absent" && errnoCode(error) === "EEXIST") throw alreadyThere();
    throw error;
  }
  if (current && current.absolutePath !== target.absolutePath) await rm(current.absolutePath, { force: true });
  return { frame: frameOf(directory, target.relativePath, request.source), created: current === undefined, sha256: sha256Hex(request.source) };
}

/** Deletes frame `id`. Throws `not_found` when no file provides it. */
export async function deleteFrame(projectRoot: string, framesDirectory: string | undefined, id: string): Promise<Frame> {
  const directory = normaliseFramesDirectory(framesDirectory);
  const frameId = checkedId(id);
  return oneAtATime(projectRoot, directory, frameId, async () => {
    const existing = onlyFrame(directory, frameId, await existingFrames(projectRoot, directory, frameId));
    if (!existing) throw new DesignplaneFileError("not_found", `There is no frame ${id}.`);
    const frame = frameOf(directory, existing.relativePath, "");
    await rm(existing.absolutePath, { force: true });
    return frame;
  });
}

const PROTECTED_TOP_LEVEL = new Set([DATA_DIRECTORY, "node_modules", ".git"]);
const FRAMEWORK_EXTENSIONS: Record<FrameFramework, readonly string[]> = { svelte: [".svelte"], react: [".tsx", ".jsx"] };

/**
 * Rewrites the relative specifiers (`./x`, `../x`) of `source` so that a file moved from `fromDirectory` to
 * `toDirectory` still imports the same files. Returns the new source and how many specifiers changed.
 */
export function rewriteRelativeImports(source: string, fromDirectory: string, toDirectory: string): { source: string; rewritten: number } {
  let result = "";
  let cursor = 0;
  let rewritten = 0;
  for (const { specifier, start, end } of scanImports(source)) {
    if (!specifier.startsWith("./") && !specifier.startsWith("../") && specifier !== "." && specifier !== "..") continue;
    const target = join(fromDirectory, specifier);
    let next = toPosix(relative(toDirectory, target)) || ".";
    if (!next.startsWith(".")) next = `./${next}`;
    if (specifier.endsWith("/") && !next.endsWith("/")) next += "/";
    if (next === specifier) continue;
    result += source.slice(cursor, start) + next;
    cursor = end;
    rewritten += 1;
  }
  return { source: result + source.slice(cursor), rewritten };
}

export interface PromoteFrameResult {
  /** Project-relative path the frame was moved from. */
  readonly from: string;
  /** Project-relative path of the promoted file. */
  readonly to: string;
  readonly framework: FrameFramework;
  readonly rewrittenImports: number;
  readonly overwritten: boolean;
}

/**
 * Moves a frame out of the frames directory to `to`, a project-relative file path (or a folder, when it ends with a
 * slash), and rewrites its relative imports so they still resolve. An existing target is refused unless `overwrite`
 * is set. Nothing else is edited: wiring the promoted file into a route or a parent component is the caller's job.
 * A frame that was saved again while it was copied stays where it is, and the promote is a `conflict`.
 */
export async function promoteFrame(projectRoot: string, framesDirectory: string | undefined, request: PromoteRequest): Promise<PromoteFrameResult> {
  const directory = normaliseFramesDirectory(framesDirectory);
  const id = checkedId(request.id);
  return oneAtATime(projectRoot, directory, id, () => promoteFrameNow(projectRoot, directory, id, request));
}

async function promoteFrameNow(projectRoot: string, directory: string, id: string, request: PromoteRequest): Promise<PromoteFrameResult> {
  const existing = onlyFrame(directory, id, await existingFrames(projectRoot, directory, id));
  if (!existing) throw new DesignplaneFileError("not_found", `There is no frame ${request.id}.`);
  const frame = frameOf(directory, existing.relativePath, "");

  let to = toPosix(request.to).replace(/^\.\//, "");
  if (to.endsWith("/")) to += `${frame.name}.${existing.extension}`;
  else if (extname(to) === "") to += `.${existing.extension}`;
  const allowed = FRAMEWORK_EXTENSIONS[frame.framework];
  if (!allowed.includes(extname(to))) {
    throw new DesignplaneFileError("invalid_request", `A ${frame.framework} frame is promoted to a ${allowed.join(" or ")} file, not ${JSON.stringify(extname(to))}.`);
  }
  const target = await resolveInside(projectRoot, to, "target path");
  const targetRelative = toPosix(relative(projectRoot, target));
  if (PROTECTED_TOP_LEVEL.has(targetRelative.split("/")[0] as string)) {
    throw new DesignplaneFileError("invalid_path", `A frame cannot be promoted into ${targetRelative.split("/")[0]}.`);
  }
  if (targetRelative === directory || targetRelative.startsWith(`${directory}/`)) {
    throw new DesignplaneFileError("invalid_path", "The target is inside the frames directory. Promote a frame to where the app keeps its routes or components.");
  }
  await refuseSymlink(target, "target path");
  if (isInside(await realPathOfNearest(resolve(projectRoot, directory)), await realPathOfNearest(target))) {
    throw new DesignplaneFileError("invalid_path", "The target is a link back into the frames directory. Promote a frame to where the app keeps its routes or components.");
  }

  let overwritten = false;
  try {
    const stats = await lstat(target);
    if (!stats.isFile()) throw new DesignplaneFileError("invalid_path", `${targetRelative} exists and is not a file.`);
    if (!request.overwrite) throw new DesignplaneFileError("exists", `${targetRelative} already exists. Pass overwrite to replace it.`);
    overwritten = true;
  } catch (error) {
    if (errnoCode(error) !== "ENOENT" && errnoCode(error) !== "ENOTDIR") throw error;
  }

  const original = await readFile(existing.absolutePath, "utf8");
  const moved = rewriteRelativeImports(original, dirname(existing.absolutePath), dirname(target));
  await mkdir(dirname(target), { recursive: true });
  await resolveInside(projectRoot, to, "target path");
  try {
    await writeFileAtomic(target, moved.source, { exclusive: !overwritten });
  } catch (error) {
    if (errnoCode(error) === "EEXIST") throw new DesignplaneFileError("exists", `${targetRelative} already exists. Pass overwrite to replace it.`);
    throw error;
  }
  // An editor may have saved the frame since it was read: that save is not removed with the frame.
  const latest = await readFile(existing.absolutePath, "utf8").catch((error: unknown) => {
    if (errnoCode(error) === "ENOENT") return null;
    throw error;
  });
  if (latest !== original) {
    // The copy made here is taken back; a file it replaced cannot be brought back.
    if (!overwritten) await rm(target, { force: true });
    throw new DesignplaneFileError("conflict", `Frame ${id} changed while it was promoted, so it was left where it is${overwritten ? `; ${targetRelative} has its earlier contents` : ""}. Promote it again.`);
  }
  await rm(existing.absolutePath, { force: true });
  return { from: frame.filePath, to: targetRelative, framework: frame.framework, rewrittenImports: moved.rewritten, overwritten };
}
