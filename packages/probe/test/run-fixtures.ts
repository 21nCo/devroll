import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';

import type { ArtifactStore } from '../src/storage/index.js';

export async function writeEvents(
  artifactStore: ArtifactStore,
  relativePath: string,
  events: Record<string, unknown>[],
): Promise<void> {
  await artifactStore.writeArtifact(
    relativePath,
    events.length > 0
      ? `${events.map((event) => JSON.stringify(event)).join('\n')}\n`
      : '',
  );
}

export async function removeRun(repoRoot: string, runId: string, sessionId: string): Promise<void> {
  await Promise.all([
    rm(path.resolve(repoRoot, '.artifacts', 'runs', runId), {
      recursive: true,
      force: true,
    }),
    rm(path.resolve(repoRoot, '.artifacts', 'session-state', `${sessionId}.json`), {
      recursive: true,
      force: true,
    }),
  ]);
}

export async function resetReportRun(repoRoot: string, runId: string, sessionId: string): Promise<void> {
  await removeRun(repoRoot, runId, sessionId);
  await mkdir(path.resolve(repoRoot, '.artifacts', 'session-state'), { recursive: true });
}
