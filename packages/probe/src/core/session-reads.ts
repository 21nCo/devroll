import path from 'node:path';
import { z } from 'zod';

import {
  createSuccessEnvelope,
  SCHEMA_VERSION,
  type JsonValue,
  type ProbefnEnvelope,
} from '../contracts/envelopes.js';
import { createProbefnError, isProbefnError, toErrorEnvelope } from '../contracts/errors.js';
import { macosAppTargetSchema } from '../contracts/flow.js';
import { canonicalRepoRoot, isMissingPath, isWithinRoot, openContainedFile, readContainedDirectory } from '../storage/contained-read.js';
import { MAX_EVENT_PAGE_BYTES } from '../storage/event-page.js';
import { iterateEventSinkFamily } from '../storage/event-reader.js';
import { assertArtifactIdentifier } from '../storage/manifest-writer.js';

export interface SessionReadOptions {
  repoRoot: string;
  artifactRoot?: string;
}

const timestamp = z.iso.datetime({ offset: true });
const runIdentitySchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  sessionId: z.string(),
  runId: z.string(),
  artifactRoot: z.string(),
  startedAt: timestamp,
  mode: z.enum(['debug', 'design-review', 'visual-regression', 'mixed']),
  browser: z.enum(['chromium', 'firefox', 'webkit']),
});

const optionalPath = z.string().min(1).optional();
const sessionSchema = runIdentitySchema.extend({
  status: z.enum(['starting', 'running', 'completed', 'failed']),
  endedAt: timestamp.optional(),
  target: macosAppTargetSchema.omit({ arguments: true }).optional(),
  resolvedUrl: z.string().optional(),
  deterministic: z.object({
    enabled: z.boolean(),
    viewport: z.object({ width: z.number().int().positive(), height: z.number().int().positive() }),
    locale: z.string(),
    timezone: z.string(),
    colorScheme: z.enum(['light', 'dark']),
    reducedMotion: z.enum(['reduce', 'no-preference']),
    animationPolicy: z.enum(['freeze', 'allow']),
    networkIdleMs: z.number().int().nonnegative(),
  }),
  artifacts: z.object({
    manifestPath: z.string().min(1),
    tracePath: z.string().min(1).nullable().optional(),
    tracePaths: z.array(z.string().min(1)).optional(),
    storageStatePath: optionalPath,
    reportJsonPath: optionalPath,
    reportMarkdownPath: optionalPath,
    consoleSinkPath: optionalPath,
    pageErrorSinkPath: optionalPath,
    networkSinkPath: optionalPath,
    devServerStdoutSinkPath: optionalPath,
    devServerStderrSinkPath: optionalPath,
  }),
});

const sinkFields = {
  console: 'consoleSinkPath',
  network: 'networkSinkPath',
  'page-errors': 'pageErrorSinkPath',
} as const;

interface ReadRoot {
  repoRoot: string;
  artifactRoot: string;
  stateDirectory: string;
}

type StateRead =
  | { kind: 'valid'; state: z.infer<typeof sessionSchema> }
  | { kind: 'missing' | 'malformed' | 'unreadable' };

interface OffsetPage {
  events: JsonValue[];
  provenance: Array<{ relativePath: string; lineNumber: number }>;
  nextOffset: number | null;
}

type ListedSession = {
  sessionId: string;
  runId: string;
  status: string;
  mode: string;
  browser: string;
  startedAt: string;
  endedAt?: string;
};

export async function listSessions(options: SessionReadOptions): Promise<ProbefnEnvelope<{ sessions: ListedSession[] }>> {
  const sessions: ListedSession[] = [];
  const warnings: string[] = [];

  try {
    const root = await resolveReadRoot(options);
    const names = await readContainedDirectory(root.repoRoot, root.stateDirectory)
      .catch(error => { if (isMissingPath(error)) return []; throw error; });
    for (const filename of names.filter(name => name.endsWith('.json')).sort()) {
      const result = await loadSession(root, filename.slice(0, -5));
      if (result.kind !== 'valid') {
        warnings.push(`Skipping ${result.kind} session state ${JSON.stringify(filename)}.`);
        continue;
      }
      const { sessionId, runId, status, mode, browser, startedAt, endedAt } = result.state;
      sessions.push({ sessionId, runId, status, mode, browser, startedAt, ...(endedAt === undefined ? {} : { endedAt }) });
    }
    sessions.sort((left, right) => Date.parse(right.startedAt) - Date.parse(left.startedAt)
      || (left.sessionId < right.sessionId ? -1 : left.sessionId > right.sessionId ? 1 : 0));
    return createSuccessEnvelope({ sessions }, warnings);
  } catch (error) {
    if (isProbefnError(error)) return toErrorEnvelope(error);
    return toErrorEnvelope(storageFailure('Could not read the session state directory.'));
  }
}

export async function readSessionEvents(
  options: SessionReadOptions & {
    sessionId: string;
    kind: 'console' | 'network' | 'page-errors';
    limit?: number;
    offset?: number;
  },
): Promise<ProbefnEnvelope<JsonValue>> {
  const limit = options.limit === undefined ? 100 : options.limit;
  const offset = options.offset === undefined ? 0 : options.offset;
  if (!validIdentifier(options.sessionId) || !Object.hasOwn(sinkFields, options.kind)
    || !Number.isSafeInteger(limit) || limit < 1 || limit > 1000
    || !Number.isSafeInteger(offset) || offset < 0) {
    return toErrorEnvelope(createProbefnError({
      code: 'E_MCP_INVALID_ARGS',
      message: 'Use a valid session ID and event kind, a limit from 1 to 1000, and a nonnegative safe integer offset.',
    }));
  }

  try {
    const root = await resolveReadRoot(options);
    const result = await loadSession(root, options.sessionId);
    if (result.kind === 'missing') {
      return toErrorEnvelope(createProbefnError({
        code: 'E_SESSION_NOT_FOUND',
        message: `Session ${options.sessionId} was not found.`,
      }));
    }
    if (result.kind !== 'valid') {
      return toErrorEnvelope(storageFailure(`Stored session state is ${result.kind}.`));
    }

    const { state } = result;
    const recorded = state.artifacts[sinkFields[options.kind]];
    const anchor = sinkAnchor(state.artifactRoot, options.kind);
    const page = await readOffsetPage(root.repoRoot, anchor, limit, offset)
      .catch(error => {
        if (isMissingPath(error)) {
          if (recorded === undefined) return emptyPage();
          throw storageFailure('Recorded event sink is missing.');
        }
        throw error;
      });
    return createSuccessEnvelope({ ...page });
  } catch (error) {
    if (isProbefnError(error)) return toErrorEnvelope(error);
    return toErrorEnvelope(storageFailure('Could not read stored session events.'));
  }
}

async function resolveReadRoot(options: SessionReadOptions): Promise<ReadRoot> {
  const requestedRepo = path.resolve(options.repoRoot);
  const repoRoot = await canonicalRepoRoot(requestedRepo);
  const requested = options.artifactRoot ?? '.artifacts';
  if (!requested || requested.includes('\0') || requested.startsWith('~')) {
    throw storageFailure('Invalid artifact root.');
  }
  const absolute = path.resolve(requestedRepo, requested);
  const relative = await artifactPathFromRepo(absolute, requestedRepo, repoRoot);
  const artifact = path.resolve(repoRoot, relative);
  return {
    repoRoot,
    artifactRoot: relative.split(path.sep).join('/') || '.',
    stateDirectory: path.join(artifact, 'session-state'),
  };
}

async function artifactPathFromRepo(absolute: string, requestedRepo: string, repoRoot: string): Promise<string> {
  if (isWithinRoot(requestedRepo, absolute)) return path.relative(requestedRepo, absolute);
  if (isWithinRoot(repoRoot, absolute)) return path.relative(repoRoot, absolute);

  // The working directory can already be canonical while an absolute argument
  // still uses a link to the repository. Keep the suffix for the contained reads
  // to check, since links within the repository are refused by those reads. The
  // shortest prefix keeps every such link in the suffix.
  let alias: string | undefined;
  for (let prefix = absolute; ; prefix = path.dirname(prefix)) {
    if (await canonicalRepoRoot(prefix).catch(() => undefined) === repoRoot) alias = prefix;
    if (prefix === path.dirname(prefix)) break;
  }
  if (alias === undefined) throw storageFailure('Artifact root escapes the repository.');
  return path.relative(alias, absolute);
}

async function loadSession(root: ReadRoot, sessionId: string): Promise<StateRead> {
  if (!validIdentifier(sessionId)) return { kind: 'malformed' };
  try {
    const raw = await readStoredJson(root.repoRoot, path.join(root.stateDirectory, `${sessionId}.json`));
    if (raw === undefined) return { kind: 'missing' };
    const parsed = sessionSchema.safeParse(raw);
    if (!parsed.success) return { kind: 'malformed' };

    const state = parsed.data;
    const runRoot = path.posix.join(root.artifactRoot, 'runs', state.runId);
    const manifestPath = path.posix.join(runRoot, 'session.json');
    if (state.sessionId !== sessionId || !validIdentifier(state.runId)
      || state.artifactRoot !== runRoot || state.artifacts.manifestPath !== manifestPath) {
      return { kind: 'malformed' };
    }
    for (const kind of Object.keys(sinkFields) as Array<keyof typeof sinkFields>) {
      const recorded = state.artifacts[sinkFields[kind]];
      if (recorded !== undefined && recorded !== sinkAnchor(runRoot, kind)) return { kind: 'malformed' };
    }

    const manifest = runIdentitySchema.safeParse(await readStoredJson(root.repoRoot, path.resolve(root.repoRoot, manifestPath)));
    if (!manifest.success || manifest.data.sessionId !== sessionId || manifest.data.runId !== state.runId
      || manifest.data.artifactRoot !== runRoot || manifest.data.startedAt !== state.startedAt
      || manifest.data.mode !== state.mode || manifest.data.browser !== state.browser) {
      return { kind: 'malformed' };
    }
    return { kind: 'valid', state };
  } catch {
    return { kind: 'unreadable' };
  }
}

async function readStoredJson(repoRoot: string, filename: string): Promise<unknown> {
  const file = await openContainedFile(repoRoot, filename).catch(error => {
    if (isMissingPath(error)) return undefined;
    throw error;
  });
  if (!file) return undefined;
  try {
    const contents = await file.readFile();
    try {
      return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(contents));
    } catch {
      return null;
    }
  } finally {
    await file.close();
  }
}

function validIdentifier(value: string): boolean {
  try {
    assertArtifactIdentifier(value);
    return true;
  } catch {
    return false;
  }
}

function storageFailure(message: string) {
  return createProbefnError({ code: 'E_STORAGE_WRITE_FAILED', message });
}

function sinkAnchor(runRoot: string, kind: keyof typeof sinkFields): string {
  return path.posix.join(runRoot, 'events', `${kind}.ndjson`);
}

function emptyPage(): OffsetPage {
  return { events: [], provenance: [], nextOffset: null };
}

async function readOffsetPage(repoRoot: string, anchor: string, limit: number, offset: number): Promise<OffsetPage> {
  const page = emptyPage();
  const emptyBytes = Buffer.byteLength(JSON.stringify(page));
  let bytes = emptyBytes;
  let skipped = 0;
  for await (const record of iterateEventSinkFamily(repoRoot, anchor, {
    maxRecordBytes: MAX_EVENT_PAGE_BYTES,
    requireContainedFiles: true,
  })) {
    if (skipped < offset) {
      skipped++;
      continue;
    }
    if (page.events.length === limit) return { ...page, nextOffset: offset + page.events.length };

    const provenance = { relativePath: record.relativePath, lineNumber: record.lineNumber };
    const event = record.payload as JsonValue;
    const recordBytes = Buffer.byteLength(JSON.stringify(event)) + Buffer.byteLength(JSON.stringify(provenance));
    const next = offset + page.events.length + 1;
    // Reserve space for either null or the continuation offset.
    const cursorBytes = Math.max(0, String(next).length - 'null'.length);
    if (bytes + recordBytes + cursorBytes + (page.events.length ? 2 : 0) > MAX_EVENT_PAGE_BYTES) {
      if (page.events.length) return { ...page, nextOffset: offset + page.events.length };
      throw createProbefnError({
        code: 'E_STORAGE_CAP_EXCEEDED',
        message: 'Stored event and its provenance exceed the page byte limit.',
        details: provenance,
      });
    }
    bytes += recordBytes + (page.events.length ? 2 : 0);
    page.events.push(event);
    page.provenance.push(provenance);
  }
  return page;
}
