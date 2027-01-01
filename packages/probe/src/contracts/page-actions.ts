import { createProbefnError } from './errors.js';

export const PAGE_ACTIONS = ['click', 'fill', 'select', 'hover', 'press'] as const;
export type PageAction = (typeof PAGE_ACTIONS)[number];

export function isPageAction(value: unknown): value is PageAction {
  return PAGE_ACTIONS.includes(value as PageAction);
}

export function unknownPageAction(value: unknown, stepIndex?: number) {
  const action = value === '' ? '""' : typeof value === 'string' ? value : `of type ${typeof value}`;
  return createProbefnError({
    code: 'E_CONFIG_INVALID',
    message: `${stepIndex === undefined ? '' : `Invalid step ${stepIndex + 1} (page.act). `}Unknown action ${action}. Known actions: ${PAGE_ACTIONS.join(', ')}.`,
    retryable: false,
  });
}

/** Refuses an unknown action before a page, a target or an earlier step is touched. */
export function assertPageAction(value: unknown): asserts value is PageAction {
  if (!isPageAction(value)) throw unknownPageAction(value);
}
