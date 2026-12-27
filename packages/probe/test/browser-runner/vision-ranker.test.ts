import { createFixtureRepository } from '../repository.js';
import { rm } from 'node:fs/promises';
import path from 'node:path';

import { beforeAll, describe, expect, it } from 'vitest';

import type { DeterministicSettings } from '../../src/contracts/config.js';
import { isProbefnError } from '../../src/contracts/errors.js';

import { performPageAction } from '../../src/browser-runner/actions.js';
import { findSemanticCandidates } from '../../src/browser-runner/semantic-find.js';
import { rankVisionCandidates } from '../../src/browser-runner/vision-ranker.js';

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
  await rm(path.resolve(projectRoot, '.artifacts', 'runs', 'run_overlay'), {
    recursive: true,
    force: true,
  });
  await rm(path.resolve(projectRoot, '.artifacts', 'session-state', 'sess_overlay.json'), {
    recursive: true,
    force: true,
  });
});

const createEphemeralContext = useEphemeralBrowserFixture(projectRoot, 'probefn-vision-', deterministic);

describe.sequential('vision-assisted ranking', () => {
  it('ranks the central checkout target first and rejects it after DOM confirmation on sess_overlay', async () => {
    const fixture = createRecordedBrowserFixture(projectRoot);
    const { startedBrowser } = await startRecordedBrowserFixture(fixture, {
      sessionId: 'sess_overlay',
      runId: 'run_overlay',
      deterministic,
      command: `${process.execPath} test/fixtures/vite-overlay/server.mjs --port 0`,
      url: 'http://127.0.0.1:0',
    }, 'debug');

    const semanticCandidates = await findSemanticCandidates(
      startedBrowser.page,
      'Checkout button',
    );
    expect(semanticCandidates).toHaveLength(2);

    const highestScore = semanticCandidates[0]?.semanticScore ?? 0;
    const rankedCandidates = await rankVisionCandidates(
      startedBrowser.page,
      'Checkout button',
      semanticCandidates.filter((candidate) => candidate.semanticScore === highestScore),
    );
    expect(rankedCandidates[0]?.candidate.element.selectorHints.id).toBe('checkout-primary');

    try {
      await performPageAction({
        repoRoot: projectRoot,
        page: startedBrowser.page,
        action: {
          kind: 'click',
          target: {
            query: 'Checkout button',
            requireDomConfirmation: true,
          },
        },
        eventPaths: startedBrowser.sinkPaths,
      });
      throw new Error('Expected overlay confirmation to reject the action.');
    } catch (error) {
      expect(isProbefnError(error)).toBe(true);
      expect(error).toMatchObject({
        code: 'E_ACTION_NOT_INTERACTABLE',
        message: 'Matched element is not safely interactable after DOM confirmation.',
        retryable: true,
        details: {
          query: 'Checkout button',
          usedVisionAssist: true,
        },
      });
    } finally {
      await completeRecordedBrowserFixture(fixture, 'sess_overlay');
    }
  });

  it('rejects query actions that would need vision assistance without DOM confirmation', async () => {
    const context = await createEphemeralContext({
      sessionId: 'sess_overlay_nodom',
      runId: 'run_overlay_nodom',
      command: `${process.execPath} test/fixtures/vite-overlay/server.mjs --port 0`,
      url: 'http://127.0.0.1:0',
    });

    try {
      await performPageAction({
        repoRoot: projectRoot,
        page: context.startedBrowser.page,
        action: {
          kind: 'click',
          target: {
            query: 'Checkout button',
            requireDomConfirmation: false,
          },
        },
        eventPaths: context.startedBrowser.sinkPaths,
      });
      throw new Error('Expected vision-assisted action without DOM confirmation to fail.');
    } catch (error) {
      expect(isProbefnError(error)).toBe(true);
      expect(error).toMatchObject({
        code: 'E_CONFIG_INVALID',
        message: 'Vision-assisted actions must require DOM confirmation.',
      });
    } finally {
      await context.browserRunner.stopSession('sess_overlay_nodom');
      await context.devServerManager.stopSession('sess_overlay_nodom');
    }
  });
});
