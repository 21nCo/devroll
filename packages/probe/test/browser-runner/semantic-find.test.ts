import { createFixtureRepository } from '../repository.js';
import { rm } from 'node:fs/promises';
import path from 'node:path';

import { beforeAll, describe, expect, it } from 'vitest';

import type { DeterministicSettings } from '../../src/contracts/config.js';
import { isProbefnError } from '../../src/contracts/errors.js';

import { performPageAction } from '../../src/browser-runner/actions.js';
import { resolveSemanticTarget } from '../../src/browser-runner/semantic-find.js';

import {
  completeRecordedBrowserFixture,
  createRecordedBrowserFixture,
  startRecordedBrowserFixture,
  useEphemeralBrowserFixture,
} from '../browser-fixture.js';

const projectRoot = await createFixtureRepository();

const deterministic: DeterministicSettings = {
  enabled: true,
  viewport: { width: 1440, height: 900 },
  locale: 'en-US',
  timezone: 'UTC',
  colorScheme: 'light',
  reducedMotion: 'reduce',
  animationPolicy: 'freeze',
  networkIdleMs: 500,
};

beforeAll(async () => {
  await rm(path.resolve(projectRoot, '.artifacts', 'runs', 'run_ambiguous'), {
    recursive: true,
    force: true,
  });
  await rm(path.resolve(projectRoot, '.artifacts', 'session-state', 'sess_ambiguous.json'), {
    recursive: true,
    force: true,
  });
});

const createEphemeralContext = useEphemeralBrowserFixture(projectRoot, 'probefn-semantic-', deterministic);

describe.sequential('semantic navigation', () => {
  it('resolves and acts on a unique semantic query without vision assistance', async () => {
    const context = await createEphemeralContext({
      sessionId: 'sess_semantic_unique',
      runId: 'run_semantic_unique',
      command: `${process.execPath} test/fixtures/vite-healthy/server.mjs --port 0`,
      url: 'http://127.0.0.1:0',
    });

    try {
      const resolvedTarget = await resolveSemanticTarget(
        context.startedBrowser.page,
        'Save button',
      );
      expect(resolvedTarget.element.elementId).toBe('el_save_button');
      expect(resolvedTarget.element.selectorHints).toMatchObject({
        id: 'save-button',
        role: 'button',
      });

      const actionResult = await performPageAction({
        repoRoot: projectRoot,
        page: context.startedBrowser.page,
        action: {
          kind: 'click',
          target: {
            query: 'Save button',
          },
        },
        eventPaths: context.startedBrowser.sinkPaths,
      });

      expect(actionResult).toEqual({
        action: 'click',
        targetElementId: 'el_save_button',
        checkpointId: null,
        usedVisionAssist: false,
        newConsoleErrors: 0,
        newPageErrors: 0,
        newNetworkFailures: 0,
      });
    } finally {
      await context.browserRunner.stopSession('sess_semantic_unique');
      await context.devServerManager.stopSession('sess_semantic_unique');
    }
  });

  it('returns ambiguity details for multiple structurally valid semantic matches and persists sess_ambiguous', async () => {
    const fixture = createRecordedBrowserFixture(projectRoot);
    const { startedBrowser } = await startRecordedBrowserFixture(fixture, {
      sessionId: 'sess_ambiguous',
      runId: 'run_ambiguous',
      deterministic,
      command: `${process.execPath} test/fixtures/vite-ambiguous/server.mjs --port 0`,
      url: 'http://127.0.0.1:0',
    }, 'debug');

    try {
      await resolveSemanticTarget(startedBrowser.page, 'Primary CTA');
      throw new Error('Expected ambiguous semantic query to fail.');
    } catch (error) {
      expect(isProbefnError(error)).toBe(true);
      expect(error).toMatchObject({
        code: 'E_ACTION_AMBIGUOUS',
        message: 'Multiple interactable elements matched the provided query.',
        retryable: true,
        details: {
          query: 'Primary CTA',
          candidateCount: 2,
        },
      });
    } finally {
      await completeRecordedBrowserFixture(fixture, 'sess_ambiguous');
    }
  });

  it('returns target-not-found for unmatched semantic queries', async () => {
    const context = await createEphemeralContext({
      sessionId: 'sess_semantic_missing',
      runId: 'run_semantic_missing',
      command: `${process.execPath} test/fixtures/vite-ambiguous/server.mjs --port 0`,
      url: 'http://127.0.0.1:0',
    });

    try {
      await resolveSemanticTarget(context.startedBrowser.page, 'Imaginary CTA');
      throw new Error('Expected unmatched semantic query to fail.');
    } catch (error) {
      expect(isProbefnError(error)).toBe(true);
      expect(error).toMatchObject({
        code: 'E_ACTION_TARGET_NOT_FOUND',
        message: 'No interactable element matched the provided query.',
      });
    } finally {
      await context.browserRunner.stopSession('sess_semantic_missing');
      await context.devServerManager.stopSession('sess_semantic_missing');
    }
  });
});
