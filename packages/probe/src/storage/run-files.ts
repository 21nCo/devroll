import { randomUUID } from 'node:crypto';
import { open, rename, rm } from 'node:fs/promises';
import path from 'node:path';

import type { CheckpointManifest } from '../contracts/index.js';

import { assertContainedDirectory, canonicalRepoRoot, isMissingPath, openContainedFile, readContainedDirectory } from './contained-read.js';
import { assertRepositoryRelativePath } from './manifest-writer.js';
import { safeDirectory } from './run-quota.js';

export interface StoredCheckpoint {
  manifest: CheckpointManifest;
  manifestPath: string;
}

/**
 * Reads and writes the files of one run or baseline folder. The paths its records name are stored data, so each must
 * lead to a plain file inside that folder: never outside it, and never through a link.
 */
export class RunFiles {
  private constructor(private readonly repoRoot: string, private readonly folder: string, private readonly canonical: string) {}

  public static async open(repoRoot: string, folder: string): Promise<RunFiles> {
    const resolved = path.resolve(repoRoot, folder);
    // The path to the repository may contain links. The path from there to the folder may not.
    const root = await canonicalRepoRoot(repoRoot);
    const canonical = path.resolve(root, path.relative(path.resolve(repoRoot), resolved));
    await assertContainedDirectory(root, canonical);
    return new RunFiles(repoRoot, resolved, canonical);
  }

  /** Read a file by its recorded repository-relative path. */
  public async read(recordedPath: string): Promise<Buffer> {
    const relative = path.relative(this.folder, path.resolve(this.repoRoot, recordedPath));
    const file = await openContainedFile(this.canonical, path.resolve(this.canonical, relative));
    try { return await file.readFile(); }
    finally { await file.close(); }
  }

  /** Open a folder for writing, creating it when it is absent. */
  public static async create(repoRoot: string, folder: string): Promise<RunFiles> {
    if (!path.isAbsolute(folder)) assertRepositoryRelativePath(folder);
    const relative = path.relative(path.resolve(repoRoot), path.resolve(repoRoot, folder)).split(path.sep).join('/');
    // The name was checked as given, so `./~baselines` stays the folder it names.
    await safeDirectory(await canonicalRepoRoot(repoRoot), `./${relative}`);
    return await RunFiles.open(repoRoot, folder);
  }

  /** Replace a file by its repository-relative path. A link in its place is replaced, never followed. */
  public async write(recordedPath: string, contents: string | Uint8Array): Promise<void> {
    const relative = path.relative(this.folder, path.resolve(this.repoRoot, recordedPath)).split(path.sep).join('/');
    await safeDirectory(this.canonical, `./${path.posix.dirname(relative)}`);
    const target = path.join(this.canonical, relative);
    const temporary = `${target}.tmp-${randomUUID()}`;
    try {
      const file = await open(temporary, 'wx');
      try { await file.writeFile(contents); }
      finally { await file.close(); }
      await rename(temporary, target);
    } finally { await rm(temporary, { force: true }); }
  }

  public async readJson<T>(recordedPath: string): Promise<T> {
    return JSON.parse((await this.read(recordedPath)).toString('utf8')) as T;
  }

  /** The readable `<directory>/<entry>/<filename>` records with their repository-relative paths; others are skipped. */
  public async records<T>(directory: string, filename: string): Promise<Array<{ value: T; recordPath: string }>> {
    const entries = await readContainedDirectory(this.canonical, path.join(this.canonical, directory));
    const records: Array<{ value: T; recordPath: string }> = [];
    for (const entry of entries) {
      const recordPath = path.relative(this.repoRoot, path.join(this.folder, directory, entry, filename)).split(path.sep).join('/');
      try { records.push({ value: await this.readJson<T>(recordPath), recordPath }); }
      catch { continue; }
    }
    return records;
  }

  /** Like `records`, with an absent directory as no records. */
  public async optionalRecords<T>(directory: string, filename: string): Promise<Array<{ value: T; recordPath: string }>> {
    return await this.records<T>(directory, filename).catch(error => { if (isMissingPath(error)) return []; throw error; });
  }

  public async checkpoint(checkpointId: string): Promise<StoredCheckpoint | undefined> {
    const found = (await this.records<CheckpointManifest>('checkpoints', 'checkpoint.json')).find(({ value }) => value.checkpointId === checkpointId);
    return found && { manifest: found.value, manifestPath: found.recordPath };
  }
}
