import {
  captureLayoutMetadata,
  captureStylesMetadata,
  type StartedBrowserSession,
} from '../src/browser-runner/index.js';
import { captureEventDeltaBaseline, createCheckpoint, diffEventDeltaSummary } from '../src/core/index.js';
import type { CreateCheckpointOptions } from '../src/core/checkpoints.js';
import type { EventDeltaBaseline } from '../src/core/deltas.js';

export async function captureFixtureCheckpoint(
  options: Pick<CreateCheckpointOptions, 'repoRoot' | 'artifactStore' | 'sessionId' | 'runId' | 'name' | 'unstable'>,
  { page, sinkPaths }: StartedBrowserSession,
  before: EventDeltaBaseline,
) {
  return createCheckpoint({
    ...options,
    browser: 'chromium',
    includeStyles: true,
    includeTrace: false,
    tracePath: null,
    delta: diffEventDeltaSummary(
      before,
      await captureEventDeltaBaseline(options.repoRoot, sinkPaths),
    ),
    source: {
      url: () => page.url(),
      viewportSize: () => page.viewportSize() ?? { width: 0, height: 0 },
      screenshot: async () => page.screenshot({ fullPage: true }),
      domSnapshot: async () => ({ html: await page.content() }),
      accessibilitySnapshot: async () => ({
        snapshot: await page.locator('body').ariaSnapshot(),
      }),
      layoutSnapshot: async () => captureLayoutMetadata(page),
      stylesSnapshot: async () => captureStylesMetadata(page),
    },
  });
}
