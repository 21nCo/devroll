import path from 'node:path';

import { createProbefnError, type RunManifest } from '../contracts/index.js';
import { RunFiles } from '../storage/run-files.js';

import { analyzeAlignment } from './design/alignment.js';
import { analyzeClippingFallback } from './design/clipping.js';
import { analyzeFocusStates } from './design/focus.js';
import { analyzeOverflowAndClipping } from './design/overflow.js';
import { analyzeResponsive } from './design/responsive.js';
import { DESIGN_SEVERITY_POLICY, dedupeDesignFindings, type AnalyzerResult, type DesignAuditBundle, type DesignFinding, type DesignTokenMap } from './design/shared.js';
import { analyzeSpacing } from './design/spacing.js';
import { analyzeTokenDrift } from './design/token-drift.js';
import { analyzeTouchTargets } from './design/touch-targets.js';
import {
  correlateRootCause,
  type CorrelationCheckpointRecord,
  type CorrelationEventRecord,
  type RootCauseCorrelationResult,
  type RootCauseHypothesis,
} from './correlation/root-cause.js';

export const ANALYZERS_PACKAGE_NAME = '@devroll/probe/analyzers';
export { pairElementsByBounds } from './design/element-pairs.js';
export { DESIGN_SEVERITY_POLICY };
export type {
  AnalyzerResult,
  DesignAuditBundle,
  DesignFinding,
  DesignTokenMap,
} from './design/shared.js';
export {
  correlateRootCause,
};
export type {
  CorrelationCheckpointRecord,
  CorrelationEventRecord,
  RootCauseCorrelationResult,
  RootCauseHypothesis,
};

export interface AuditDesignOptions {
  tokenMap?: DesignTokenMap;
  warnOnMissingTokenMap?: boolean;
}

export async function loadCheckpointAuditBundle(input: {
  repoRoot: string;
  artifactRoot: string;
  checkpointId: string;
}): Promise<DesignAuditBundle> {
  const run = await RunFiles.open(input.repoRoot, input.artifactRoot);
  const checkpoint = await run.checkpoint(input.checkpointId);
  if (!checkpoint) {
    throw createProbefnError({
      code: 'E_STORAGE_WRITE_FAILED',
      message: `Checkpoint ${input.checkpointId} was not found under ${input.artifactRoot}.`,
      retryable: false,
      details: {
        checkpointId: input.checkpointId,
      },
    });
  }

  const { manifest: checkpointManifest, manifestPath } = checkpoint;
  const runManifest = await run.readJson<RunManifest>(path.join(input.artifactRoot, 'session.json'));
  const artifactIndex = new Map(
    checkpointManifest.artifacts.map((artifact) => [artifact.kind, artifact.path]),
  );
  const layoutRelativePath = artifactIndex.get('layout');
  if (!layoutRelativePath) {
    throw createProbefnError({
      code: 'E_ANALYZER_FAILURE',
      message: `Checkpoint ${input.checkpointId} does not include layout metadata.`,
      retryable: false,
    });
  }

  const stylesRelativePath = artifactIndex.get('styles');
  return {
    sessionId: checkpointManifest.sessionId,
    checkpointId: checkpointManifest.checkpointId,
    checkpointPath: manifestPath,
    layoutPath: layoutRelativePath,
    viewport: checkpointManifest.viewport,
    layout: await run.readJson(layoutRelativePath),
    ...(stylesRelativePath
      ? { styles: await run.readJson(stylesRelativePath) }
      : {}),
    unstable: checkpointManifest.unstable === true || runManifest.unstable === true,
  };
}

export function auditDesignBundle(
  bundle: DesignAuditBundle,
  options: AuditDesignOptions = {},
): AnalyzerResult {
  const findings: DesignFinding[] = [];
  const warnings: string[] = [];

  const overflowFindings = analyzeOverflowAndClipping(bundle);
  findings.push(...overflowFindings);
  findings.push(...analyzeClippingFallback(bundle));
  findings.push(...analyzeSpacing(bundle));
  findings.push(...analyzeAlignment(bundle));
  findings.push(...analyzeResponsive(bundle, overflowFindings));

  const tokenAndContrast = analyzeTokenDrift(bundle, options.tokenMap, {
    ...(options.warnOnMissingTokenMap !== undefined
      ? { warnOnMissingTokenMap: options.warnOnMissingTokenMap }
      : {}),
  });
  findings.push(...tokenAndContrast.findings);
  warnings.push(...tokenAndContrast.warnings);

  findings.push(...analyzeFocusStates(bundle));
  findings.push(...analyzeTouchTargets(bundle));

  if (bundle.unstable) {
    warnings.push(`Checkpoint ${bundle.checkpointId} was captured during dev-server instability.`);
  }

  return {
    findings: dedupeDesignFindings(findings),
    warnings: dedupeStrings(warnings),
  };
}

export function extractDesignTokenMap(
  analyzersConfig: unknown,
): DesignTokenMap | undefined {
  if (
    analyzersConfig &&
    typeof analyzersConfig === 'object' &&
    'design' in analyzersConfig
  ) {
    const designConfig = (analyzersConfig as { design?: unknown }).design;
    if (
      designConfig &&
      typeof designConfig === 'object' &&
      'tokenMap' in designConfig
    ) {
      return (designConfig as { tokenMap?: DesignTokenMap }).tokenMap;
    }
  }

  return undefined;
}

function dedupeStrings(values: string[]): string[] {
  return [...new Set(values)];
}

export { createCorrelationAccumulator } from './correlation/root-cause.js';
