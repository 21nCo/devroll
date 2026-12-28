import type { Page } from 'playwright';
import { sensitiveCheckpointFormSelector } from '../core/checkpoint-html.js';
import { localCheckpointFrame } from './checkpoint-accessibility.js';

export async function readPageWithFormValues<Result, Args>(
  page: Page, selector: string, read: (elements: Element[], args: Args) => Result, args: Args,
): Promise<{ value: Result; formValues: string[] }> {
  const { selectors } = localCheckpointFrame(page);
  if (selectors._parseSelector(selector, false).world !== 'utility') {
    throw new Error('The flow check selector cannot be evaluated in isolation');
  }
  const captured = await selectors.callOnSelector(
    { selector, strict: false, callWithoutMatches: true },
    ({ elements, injected }, { readSource, args, sensitiveSelector }) => {
      const formValues = new Set<string>();
      let root = document;
      // A frame selector can read a document in a different origin from its parent.
      for (let frame = window; frame.parent !== frame; frame = frame.parent as typeof window) {
        try { root = frame.parent.document; }
        catch (error) {
          if (!(error instanceof DOMException) || error.name !== 'SecurityError') throw error;
          break;
        }
      }
      const roots: ParentNode[] = [root];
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
      // The reader is Probe's own callback, run in the same isolated world as the control reads.
      const readPage = injected.eval(`(${readSource})`) as typeof read;
      return { value: readPage(elements, args), formValues: [...formValues] };
    }, { readSource: String(read), args, sensitiveSelector: sensitiveCheckpointFormSelector },
  );
  if (!captured) throw new Error('The page detached during the flow check');
  return captured.result;
}
