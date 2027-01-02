import { describe, expect, it } from 'vitest';

import { analyzeClippingFallback } from '../../src/analyzers/design/clipping.js';
import { analyzeFocusStates } from '../../src/analyzers/design/focus.js';
import { analyzeOverflowAndClipping } from '../../src/analyzers/design/overflow.js';
import type { DesignAuditBundle } from '../../src/analyzers/design/shared.js';
import { analyzeTokenDrift } from '../../src/analyzers/design/token-drift.js';
import { analyzeTouchTargets } from '../../src/analyzers/design/touch-targets.js';
import { redactKnownCredentials, redactLabel, redactSensitiveData } from '../../src/storage/index.js';
import { diffSemanticLayouts } from '../../src/visual-baselines/semantic-diff.js';

/** What both report formats make of a sentence. */
const reported = (sentence: string) => redactKnownCredentials(redactSensitiveData(sentence).value);

const bundleOf = (name: string) => {
  const bounds = { x: 0, y: 0, width: 30, height: 30 };
  const style = {
    role: 'button', testId: 'primary-action', name, text: name, visible: true, focusable: true, focusIndicatorVisible: false, bounds, overflowX: 'hidden', overflowY: 'visible',
    textOverflow: 'ellipsis', scrollWidth: 60, clientWidth: 30, scrollHeight: 30, clientHeight: 30, color: 'rgb(250, 250, 250)', backgroundColor: 'rgb(255, 255, 255)',
  };
  const layout = { elementId: 'el_1', role: 'button', name, text: name, visible: true, disabled: false, bounds: { ...bounds, width: 824 }, selectorHints: {} };
  return {
    sessionId: 'sess_example', checkpointId: 'chk_example', checkpointPath: 'checkpoint.json', layoutPath: 'layout.json', unstable: false,
    viewport: { width: 800, height: 600 }, layout: { elements: [layout] }, styles: { elements: [style] },
  } as unknown as DesignAuditBundle;
};

describe('the name of an element in the sentence of a finding', () => {
  it.each([
    ['overflow', analyzeOverflowAndClipping, 'overflows the viewport by 24px at 800px width.'],
    ['clipping', analyzeClippingFallback, 'has clipped content in its rendered box.'],
    ['focus', analyzeFocusStates, 'has no visible outline.'],
    ['touch', analyzeTouchTargets, 'is only 30x30px and falls below the 44x44 touch target guideline.'],
    ['contrast', (bundle: DesignAuditBundle) => analyzeTokenDrift(bundle).findings, 'has low contrast metadata (1.04:1).'],
  ])('leaves the rest of the sentence readable: %s', (_, analyze, rest) => {
    for (const name of ['Authorization: required', 'Password: required', 'headers["Authorization"] = Token test-value-1', 'api_key=test-value-1', 'Cookie: a=test-value-1; b=2']) {
      const sentences = analyze(bundleOf(name)).map(finding => reported(finding.summary));
      expect(sentences.some(sentence => sentence.endsWith(rest)), sentences.join()).toBe(true);
      expect(sentences.join()).not.toMatch(/test.value/i);
    }
  });

  it('leaves the rest of the sentence readable in a comparison with a baseline', () => {
    const row = (x: number) => ({ ...bundleOf('Authorization.value: required').layout.elements[0]!, bounds: { x, y: 0, width: 100, height: 20 } });
    const [finding] = diffSemanticLayouts({
      baselineKey: 'key', baselineLayoutPath: 'base.json', currentLayoutPath: 'cur.json', diffPath: 'diff.json',
      baselineLayout: { elements: [row(0)] }, currentLayout: { elements: [row(40)] },
    });
    expect(reported(finding!.summary)).toBe('Authorization.Value [REDACTED] moved by 40px relative to the baseline.');
  });

  it.each(['Total: 5', 'Ratio 16:9', 'Save = done', 'Authorization', 'Sign in'])('is not changed without a sensitive name before a separator: %s', name => {
    expect(redactLabel(name)).toBe(name);
  });
});
