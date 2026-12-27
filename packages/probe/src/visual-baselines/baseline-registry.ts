import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  auditDesignBundle,
  loadCheckpointAuditBundle,
  type DesignFinding,
} from '../analyzers/index.js';
import { createProbefnError, SCHEMA_VERSION, type BrowserEngine, type CheckpointManifest, type DeterministicSettings } from '../contracts/index.js';
import { filterSensitiveExportData } from '../storage/index.js';
import { RunFiles } from '../storage/run-files.js';

import { parseBaselineKey, type ColorScheme, type ViewportTag } from './baseline-key.js';

export const DEFAULT_BASELINE_ROOT = '.artifacts/baselines';

export interface BaselineRegistry {
  schemaVersion: typeof SCHEMA_VERSION;
  replacementPolicy: 'replace';
  entries: BaselineRegistryEntry[];
}

export interface BaselineRegistryEntry {
  baselineKey: string;
  routeIdentity: string;
  viewportTag: ViewportTag;
  browser: BrowserEngine;
  colorScheme: ColorScheme;
  dimensions: {
    width: number;
    height: number;
  };
  timezoneTag: string;
  sourceSessionId: string;
  sourceRunId: string;
  sourceCheckpointId: string;
  sourceCheckpointPath: string;
  deterministic: DeterministicSettings;
  artifacts: BaselineArtifactIndex;
  analyzerSummary: {
    findings: DesignFinding[];
    warnings: string[];
  };
  recordedAt: string;
}

export interface BaselineArtifactIndex {
  checkpointManifestPath: string;
  screenshotPath: string;
  domPath: string;
  axPath: string;
  layoutPath: string;
  stylesPath?: string;
}

export interface LoadedCheckpointArtifacts {
  manifest: CheckpointManifest;
  manifestPath: string;
  artifactPaths: Record<string, string>;
  files: RunFiles;
}

export interface RecordBaselineInput {
  repoRoot: string;
  artifactRoot: string;
  baselineRoot?: string;
  checkpointId: string;
  baselineKey: string;
  sessionId: string;
  runId: string;
  deterministic: DeterministicSettings;
  now?: () => string;
}

export interface RecordBaselineResult {
  baselineKey: string;
  registryPath: string;
  sourceCheckpointId: string;
  warnings: string[];
}

export async function recordBaseline(
  input: RecordBaselineInput,
): Promise<RecordBaselineResult> {
  const baselineRoot = normalizeRepoRelativePath(input.baselineRoot ?? DEFAULT_BASELINE_ROOT);
  const parsedKey = parseBaselineKey(input.baselineKey);
  const checkpoint = await loadCheckpointArtifacts({
    repoRoot: input.repoRoot,
    artifactRoot: input.artifactRoot,
    checkpointId: input.checkpointId,
  });
  const now = input.now ?? (() => new Date().toISOString());
  const warnings: string[] = [];

  if (
    parsedKey.width !== checkpoint.manifest.viewport.width ||
    parsedKey.height !== checkpoint.manifest.viewport.height
  ) {
    warnings.push(
      'Baseline key dimensions differ from checkpoint viewport; a distinct baseline entry was recorded.',
    );
  }

  const entryRoot = path.posix.join(
    baselineRoot,
    'entries',
    sanitizeBaselineKey(input.baselineKey),
  );
  const copiedArtifacts = await copyCheckpointArtifacts(
    input.repoRoot,
    entryRoot,
    checkpoint,
  );

  const analyzerBundle = await loadCheckpointAuditBundle({
    repoRoot: input.repoRoot,
    artifactRoot: input.artifactRoot,
    checkpointId: input.checkpointId,
  });
  const analyzerSummary = auditDesignBundle(analyzerBundle);

  const entry: BaselineRegistryEntry = {
    baselineKey: input.baselineKey,
    routeIdentity: parsedKey.routeIdentity,
    viewportTag: parsedKey.viewportTag,
    browser: checkpoint.manifest.browser,
    colorScheme: input.deterministic.colorScheme,
    dimensions: checkpoint.manifest.viewport,
    timezoneTag: parsedKey.timezoneTag,
    sourceSessionId: input.sessionId,
    sourceRunId: input.runId,
    sourceCheckpointId: checkpoint.manifest.checkpointId,
    sourceCheckpointPath: checkpoint.manifestPath,
    deterministic: input.deterministic,
    artifacts: copiedArtifacts,
    analyzerSummary,
    recordedAt: now(),
  };

  const registry = await readBaselineRegistry(input.repoRoot, baselineRoot);
  const nextEntries = registry.entries.filter(
    (candidate) => candidate.baselineKey !== input.baselineKey,
  );
  nextEntries.push(entry);
  nextEntries.sort((left, right) => left.baselineKey.localeCompare(right.baselineKey));

  const nextRegistry: BaselineRegistry = {
    schemaVersion: SCHEMA_VERSION,
    replacementPolicy: 'replace',
    entries: nextEntries,
  };

  const registryPath = path.posix.join(baselineRoot, 'registry.json');
  await writeJsonAtomic(
    input.repoRoot,
    registryPath,
    filterSensitiveExportData(nextRegistry).value,
  );

  return {
    baselineKey: input.baselineKey,
    registryPath,
    sourceCheckpointId: checkpoint.manifest.checkpointId,
    warnings,
  };
}

export async function readBaselineRegistry(
  repoRoot: string,
  baselineRoot = DEFAULT_BASELINE_ROOT,
): Promise<BaselineRegistry> {
  const registryPath = path.resolve(repoRoot, baselineRoot, 'registry.json');
  try {
    return JSON.parse(await readFile(registryPath, 'utf8')) as BaselineRegistry;
  } catch (error) {
    if (isMissingFile(error)) {
      return {
        schemaVersion: SCHEMA_VERSION,
        replacementPolicy: 'replace',
        entries: [],
      };
    }

    throw error;
  }
}

export async function getBaselineEntry(
  repoRoot: string,
  baselineRoot: string,
  baselineKey: string,
): Promise<BaselineRegistryEntry> {
  const registry = await readBaselineRegistry(repoRoot, baselineRoot);
  const entry = registry.entries.find((candidate) => candidate.baselineKey === baselineKey);
  if (!entry) {
    throw createProbefnError({
      code: 'E_BASELINE_NOT_FOUND',
      message: `Baseline ${baselineKey} was not found.`,
      retryable: false,
      details: {
        baselineKey,
      },
    });
  }

  return entry;
}

export async function loadCheckpointArtifacts(input: {
  repoRoot: string;
  artifactRoot: string;
  checkpointId: string;
}): Promise<LoadedCheckpointArtifacts> {
  const files = await RunFiles.open(input.repoRoot, input.artifactRoot);
  const checkpoint = await files.checkpoint(input.checkpointId);
  if (checkpoint) {
    return {
      ...checkpoint,
      artifactPaths: Object.fromEntries(checkpoint.manifest.artifacts.map(artifact => [artifact.kind, artifact.path])),
      files,
    };
  }

  throw createProbefnError({
    code: 'E_STORAGE_WRITE_FAILED',
    message: `Checkpoint ${input.checkpointId} was not found under ${input.artifactRoot}.`,
    retryable: false,
    details: {
      checkpointId: input.checkpointId,
    },
  });
}

async function copyCheckpointArtifacts(
  repoRoot: string,
  entryRoot: string,
  checkpoint: LoadedCheckpointArtifacts,
): Promise<BaselineArtifactIndex> {
  const copied: BaselineArtifactIndex = {
    checkpointManifestPath: path.posix.join(entryRoot, 'checkpoint.json'),
    screenshotPath: path.posix.join(entryRoot, 'screenshot.png'),
    domPath: path.posix.join(entryRoot, 'dom.json'),
    axPath: path.posix.join(entryRoot, 'ax.json'),
    layoutPath: path.posix.join(entryRoot, 'layout.json'),
  };

  if (checkpoint.artifactPaths.styles) {
    copied.stylesPath = path.posix.join(entryRoot, 'styles.json');
  }

  const sources: Array<[string, string]> = [
    [checkpoint.manifestPath, copied.checkpointManifestPath],
    [requiredArtifact(checkpoint, 'screenshot'), copied.screenshotPath],
    [requiredArtifact(checkpoint, 'dom'), copied.domPath],
    [requiredArtifact(checkpoint, 'ax'), copied.axPath],
    [requiredArtifact(checkpoint, 'layout'), copied.layoutPath],
    ...(copied.stylesPath && checkpoint.artifactPaths.styles
      ? [[checkpoint.artifactPaths.styles, copied.stylesPath] satisfies [string, string]]
      : []),
  ];
  // Read every file before writing one, so a refused file leaves the stored baseline as it was.
  const contents = await Promise.all(sources.map(async ([source, target]) => ({ target, bytes: await checkpoint.files.read(source) })));
  await mkdir(path.resolve(repoRoot, entryRoot), { recursive: true });
  await Promise.all(contents.map(({ target, bytes }) => writeFile(path.resolve(repoRoot, target), bytes)));

  return copied;
}

function requiredArtifact(
  checkpoint: LoadedCheckpointArtifacts,
  kind: 'screenshot' | 'dom' | 'ax' | 'layout',
): string {
  const relativePath = checkpoint.artifactPaths[kind];
  if (!relativePath) {
    throw createProbefnError({
      code: 'E_STORAGE_WRITE_FAILED',
      message: `Checkpoint ${checkpoint.manifest.checkpointId} is missing required ${kind} artifact.`,
      retryable: false,
    });
  }

  return relativePath;
}

function sanitizeBaselineKey(baselineKey: string): string {
  return baselineKey.replace(/[^a-zA-Z0-9._-]+/g, '-');
}

function normalizeRepoRelativePath(value: string): string {
  const normalized = value.split(path.sep).join(path.posix.sep);
  if (path.isAbsolute(normalized) || normalized.startsWith('..')) {
    throw createProbefnError({
      code: 'E_CONFIG_INVALID',
      message: `${value} must be a repository-relative path.`,
      retryable: false,
    });
  }

  return normalized;
}

async function writeJsonAtomic(
  repoRoot: string,
  relativePath: string,
  value: unknown,
): Promise<void> {
  const targetPath = path.resolve(repoRoot, relativePath);
  await mkdir(path.dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.tmp`;
  await writeFile(tempPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  await import('node:fs/promises').then(({ rename }) => rename(tempPath, targetPath));
}

function isMissingFile(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === 'object' &&
      'code' in error &&
      (error as { code?: string }).code === 'ENOENT',
  );
}
