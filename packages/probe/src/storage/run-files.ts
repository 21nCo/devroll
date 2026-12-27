import { realpath } from 'node:fs/promises';
import path from 'node:path';

import type { CheckpointManifest } from '../contracts/index.js';

import { isMissingPath, openContainedFile, readContainedDirectory } from './contained-read.js';

export interface StoredCheckpoint {
  manifest: CheckpointManifest;
  manifestPath: string;
}

/**
 * Reads the files of one run or baseline folder. The paths its records name are stored data, so each must lead to a plain
 * file inside that folder: never outside it, and never through a link.
 */
export class RunFiles {
  private constructor(private readonly repoRoot: string, private readonly folder: string, private readonly canonical: string) {}

  public static async open(repoRoot: string, folder: string): Promise<RunFiles> {
    const resolved = path.resolve(repoRoot, folder);
    return new RunFiles(repoRoot, resolved, await realpath(resolved));
  }

  /** Read a file by its recorded repository-relative path. */
  public async read(recordedPath: string): Promise<Buffer> {
    const relative = path.relative(this.folder, path.resolve(this.repoRoot, recordedPath));
    const file = await openContainedFile(this.canonical, path.resolve(this.canonical, relative));
    try { return await file.readFile(); }
    finally { await file.close(); }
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
