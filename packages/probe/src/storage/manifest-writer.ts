import { createHash, randomUUID } from 'node:crypto';
import { rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { createProbefnError } from '../contracts/errors.js';
import type { JsonValue } from '../contracts/envelopes.js';
import { startsWithDrive } from '../contracts/drive-path.js';
import { canonicalRepoRoot } from './contained-read.js';
import { safeDirectory, safeFile } from './run-quota.js';

/** An identifier must remain one path segment after normalization. */
/**
 * Longest run id, session id or other artifact identifier accepted anywhere.
 * Identifiers become path segments and are stored in records (such as the
 * trace scratch registry) that use the same bound, so admission enforces it.
 */
export const MAX_ARTIFACT_IDENTIFIER_LENGTH = 128;

/**
 * An identifier for a resource owned by another one (for example a browser
 * session for a probe session), always within MAX_ARTIFACT_IDENTIFIER_LENGTH.
 * When `parent__kind__unique` would be too long, the parent is shortened to a
 * readable prefix plus a hash of the full parent id, so distinct parents stay
 * distinct. Callers keep the parent id separately; this is never parsed back.
 */
export function childArtifactIdentifier(parentId: string, kind: string, unique: string): string {
  const suffix = `__${kind}__${unique}`;
  const room = MAX_ARTIFACT_IDENTIFIER_LENGTH - suffix.length;
  if (parentId.length <= room) return `${parentId}${suffix}`;
  const hash = createHash('sha256').update(parentId).digest('hex').slice(0, 12);
  return `${parentId.slice(0, Math.max(0, room - hash.length - 1))}-${hash}${suffix}`;
}

export function assertArtifactIdentifier(value: string, label = 'Artifact identifier'): void {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9._-]+$/.test(value) || value === '.' || value === '..') {
    throw createProbefnError({ code: 'E_STORAGE_WRITE_FAILED',
      message: `${label} must be a non-reserved path segment.`, retryable: false });
  }
  if (value.length > MAX_ARTIFACT_IDENTIFIER_LENGTH) {
    throw createProbefnError({ code: 'E_STORAGE_WRITE_FAILED',
      message: `${label} must be at most ${MAX_ARTIFACT_IDENTIFIER_LENGTH} characters.`, retryable: false });
  }
}

export function assertRepositoryRelativePath(relativePath: string): string {
  if (startsWithDrive(relativePath)) {
    throw createProbefnError({
      code: 'E_STORAGE_WRITE_FAILED',
      message: `Artifact path ${relativePath} must not start with a drive name.`,
      retryable: false,
      details: {
        path: relativePath,
      },
    });
  }

  if (
    relativePath.length === 0 ||
    path.isAbsolute(relativePath) ||
    relativePath.startsWith('~')
  ) {
    throw createProbefnError({
      code: 'E_STORAGE_WRITE_FAILED',
      message: `Artifact path ${relativePath || '<empty>'} must be repository-relative.`,
      retryable: false,
      details: {
        path: relativePath,
      },
    });
  }

  const normalized = path.posix.normalize(relativePath.replaceAll(path.sep, path.posix.sep));

  if (normalized === '..' || normalized.startsWith('../')) {
    throw createProbefnError({
      code: 'E_STORAGE_WRITE_FAILED',
      message: `Artifact path ${relativePath} escapes the repository root.`,
      retryable: false,
      details: {
        path: relativePath,
      },
    });
  }

  return normalized;
}

export async function writeJsonManifestAtomic(
  repoRoot: string,
  relativePath: string,
  value: JsonValue | Record<string, unknown> | unknown[] | object,
): Promise<number> {
  return writeAtomicFile(
    repoRoot,
    relativePath,
    `${JSON.stringify(value, null, 2)}\n`,
  );
}

export async function writeAtomicFile(
  repoRoot: string,
  relativePath: string,
  contents: string | Uint8Array,
): Promise<number> {
  const normalizedPath = assertRepositoryRelativePath(relativePath);

  try {
    const root = await canonicalRepoRoot(repoRoot);
    const absolutePath = path.join(root, normalizedPath);
    const tempPath = path.join(path.dirname(absolutePath), `.tmp-${process.pid}-${randomUUID()}`);
    await safeDirectory(root, `./${path.posix.dirname(normalizedPath)}`);
    await safeFile(absolutePath);
    await writeFile(tempPath, contents, { flag: 'wx' });
    await rename(tempPath, absolutePath);
    const fileStats = await stat(absolutePath);
    return fileStats.size;
  } catch (error) {
    throw createProbefnError({
      code: 'E_STORAGE_WRITE_FAILED',
      message: `Could not write artifact ${normalizedPath}.`,
      retryable: false,
      details: {
        path: normalizedPath,
      },
      cause: error,
    });
  }
}
