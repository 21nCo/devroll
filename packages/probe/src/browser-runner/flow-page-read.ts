import { setTimeout as delay } from 'node:timers/promises';
import type { Frame, Page } from 'playwright';
import { sensitiveCheckpointFormSelector } from '../core/checkpoint-html.js';
import { localCheckpointFrame, localFrame } from './checkpoint-accessibility.js';

const FRAME_SAMPLE_LIMIT_MS = 1000;

/** Serialized into a page: the values of the sensitive fields below a document, its open shadow roots and the frames it can enter. */
function collectFormValues(root: ParentNode, sensitiveSelector: string): string[] {
  const formValues = new Set<string>();
  const roots = [root];
  for (const container of roots) {
    for (const element of Array.from(container.querySelectorAll('*'))) {
      if (element.shadowRoot) roots.push(element.shadowRoot);
      if (element.localName === 'iframe' || element.localName === 'frame') {
        const frameDocument = (element as HTMLIFrameElement).contentDocument;
        if (frameDocument) roots.push(frameDocument);
      }
      if (!element.matches(sensitiveSelector)) continue;
      const field = element as HTMLInputElement | HTMLTextAreaElement;
      if (['checkbox', 'file', 'radio'].includes(field.type)) continue;
      for (const value of [field.value, field.defaultValue]) {
        if (value.trim() && value !== '[REDACTED]') formValues.add(value);
      }
    }
  }
  return [...formValues];
}

async function sampleFrame(frame: Frame): Promise<string[] | undefined> {
  const captured = await localFrame(frame).selectors.callOnSelector(
    { selector: ':root', strict: false, callWithoutMatches: true },
    ({ injected }, { collectSource, sensitiveSelector }) =>
      (injected.eval(`(${collectSource})`) as typeof collectFormValues)(document, sensitiveSelector),
    { collectSource: String(collectFormValues), sensitiveSelector: sensitiveCheckpointFormSelector },
  );
  return captured?.result;
}

/** The form values of every frame of the page, or undefined when one of them cannot be read in time. */
async function sampleFrames(page: Page, limitMs: number): Promise<string[] | undefined> {
  try {
    const frames = page.frames();
    if (frames.length < 2) return []; // The read itself covers a page without frames.
    const samples = await Promise.race([
      Promise.all(frames.map(sampleFrame)), delay(limitMs, undefined, { ref: false }),
    ]);
    return samples?.every(sample => sample !== undefined) ? samples.flat() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Reads the page and the values of its sensitive form fields. `value` is known first; `formValues` follows once
 * every frame was read, and is undefined when a frame could not be, so the caller leaves page text out.
 * Each of the two reads of the frames may take `frameLimitMs`.
 */
export async function readPageWithFormValues<Result, Args>(
  page: Page, selector: string, read: (elements: Element[], args: Args) => Result, args: Args, frameLimitMs = FRAME_SAMPLE_LIMIT_MS,
): Promise<{ value: Result; formValues: Promise<string[] | undefined> }> {
  const { selectors } = localCheckpointFrame(page);
  if (selectors._parseSelector(selector, false).world !== 'utility') {
    throw new Error('The flow check selector cannot be evaluated in isolation');
  }
  // A page cannot enter its frames of another origin, so each frame is read on its own, before and after the page.
  const before = await sampleFrames(page, frameLimitMs);
  const captured = await selectors.callOnSelector(
    { selector, strict: false, callWithoutMatches: true },
    ({ elements, injected }, { readSource, collectSource, args, sensitiveSelector }) => {
      let root = document;
      // A frame selector can read a document in a different origin from its parent.
      for (let frame = window; frame.parent !== frame; frame = frame.parent as typeof window) {
        try { root = frame.parent.document; }
        catch (error) {
          if (!(error instanceof DOMException) || error.name !== 'SecurityError') throw error;
          break;
        }
      }
      const formValues = (injected.eval(`(${collectSource})`) as typeof collectFormValues)(root, sensitiveSelector);
      // The reader is Probe's own callback, run in the same isolated world as the control reads.
      const readPage = injected.eval(`(${readSource})`) as typeof read;
      return { value: readPage(elements, args), formValues };
    }, {
      readSource: String(read), collectSource: String(collectFormValues), args, sensitiveSelector: sensitiveCheckpointFormSelector,
    },
  );
  if (!captured) throw new Error('The page detached during the flow check');
  const { value, formValues } = captured.result;
  return {
    value,
    formValues: before ? sampleFrames(page, frameLimitMs).then(after => after && [...new Set([...before, ...formValues, ...after])])
      : Promise.resolve(undefined),
  };
}
