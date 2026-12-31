import { z } from 'zod';
import { createProbefnError } from './errors.js';
import { isPageAction, unknownPageAction, type PageAction } from './page-actions.js';

const timeoutMs = z.number().int().min(1).max(60_000).optional();
const string = z.string();
const nonempty = string.min(1);
const selector = nonempty.refine(value => value.trim().length > 0, 'selector must not be blank');
const count = z.number().int().nonnegative();
const regex = string.refine(value => {
  try {
    new RegExp(value);
    return true;
  } catch {
    return false;
  }
}, 'must be a valid regular expression');
const matchText = { equals: string.optional(), contains: string.optional() };
const element = { selector: selector.optional(), query: nonempty.optional() };

const expectStepSchema = z.discriminatedUnion('command', [
  z.strictObject({ command: z.literal('expect.url'), ...matchText, matches: regex.optional(), timeoutMs }),
  z.strictObject({ command: z.literal('expect.visible'), ...element, timeoutMs }),
  z.strictObject({ command: z.literal('expect.hidden'), ...element, timeoutMs }),
  z.strictObject({ command: z.literal('expect.text'), ...element, ...matchText, timeoutMs }),
  z.strictObject({ command: z.literal('expect.count'), selector, equals: count, timeoutMs }),
  z.strictObject({
    command: z.literal('expect.network'),
    urlContains: string.optional(),
    urlMatches: regex.optional(),
    method: nonempty.optional(),
    status: z.union([count, z.enum(['2xx', '3xx', '4xx', '5xx'])]).optional(),
    min: count.optional(),
  }),
  z.strictObject({ command: z.literal('expect.noConsoleErrors'), since: z.enum(['flow', 'step']).optional() }),
]).superRefine((step, context) => {
  const oneOf = (fields: Record<string, unknown>) => {
    if (Object.values(fields).filter(value => value !== undefined).length !== 1) {
      context.addIssue({ code: 'custom', message: `requires exactly one of ${Object.keys(fields).join(', ')}` });
    }
  };
  switch (step.command) {
    case 'expect.url':
      oneOf({ equals: step.equals, contains: step.contains, matches: step.matches });
      break;
    case 'expect.visible':
    case 'expect.hidden':
    case 'expect.text':
      oneOf({ selector: step.selector, query: step.query });
      if (step.command === 'expect.text') oneOf({ equals: step.equals, contains: step.contains });
      break;
    case 'expect.network':
      oneOf({ urlContains: step.urlContains, urlMatches: step.urlMatches });
      break;
  }
});

export type FlowExpectStep = z.infer<typeof expectStepSchema>;

// Older steps ignore unrelated fields and accept both locator fields, with selector precedence.
type PlaybackStep =
  | { command: 'page.open'; url: string }
  | { command: 'page.act'; action: PageAction; query?: string; selector?: string; value?: string; key?: string }
  | { command: 'checkpoint.create'; name: string; includeTrace?: boolean; includeStyles?: boolean }
  | { command: 'report.export'; format?: 'json' | 'markdown' };

export type BrowserFlowStep = PlaybackStep | FlowExpectStep;
export type BrowserFlow = { version: 1; steps: BrowserFlowStep[] };

function invalidFlow(message: string): never {
  throw createProbefnError({ code: 'E_CONFIG_INVALID', message, retryable: false });
}

export function parseBrowserFlow(input: unknown): BrowserFlow {
  if (!input || typeof input !== 'object' || !('version' in input) || input.version !== 1
    || !('steps' in input) || !Array.isArray(input.steps)) {
    invalidFlow('Flow file must contain version: 1 and a steps array.');
  }
  return { version: 1, steps: input.steps.map(parseStep) };
}

function parseStep(input: unknown, index: number): BrowserFlowStep {
  if (!input || typeof input !== 'object' || !('command' in input) || typeof input.command !== 'string') {
    invalidFlow('Unsupported flow step <none>.');
  }
  const step = input as BrowserFlowStep;
  switch (step.command) {
    case 'page.open':
      if (!step.url) invalidFlow('Flow step page.open requires a url.');
      return step;
    case 'page.act':
      if (step.action !== undefined && !isPageAction(step.action)) throw unknownPageAction(step.action, index);
      if (step.selector !== undefined && !selector.safeParse(step.selector).success) {
        invalidFlow(`Invalid selector at step ${index + 1} (page.act).`);
      }
      if (!step.action || (!step.query && !step.selector)) invalidFlow('Flow step page.act requires action and query or selector.');
      if (step.action === 'fill' && step.value === undefined) invalidFlow('Fill actions require a value.');
      if (step.action === 'select' && step.value === undefined) invalidFlow('Select actions require a value.');
      if (step.action === 'press' && !step.key) invalidFlow('Press actions require a key.');
      return step;
    case 'checkpoint.create':
      if (!step.name) invalidFlow('Flow step checkpoint.create requires a name.');
      return step;
    case 'report.export':
      return step;
    default: {
      if (!step.command.startsWith('expect.')) {
        invalidFlow(`Unsupported flow step ${step.command}.`);
      }
      const parsed = expectStepSchema.safeParse(step);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        // Validation diagnostics identify fields without echoing values or unknown keys.
        const field = issue?.path[0];
        const reason = issue?.code === 'custom' ? issue.message : 'invalid, missing or extra fields';
        invalidFlow(`Invalid flow check at step ${index + 1}${typeof field === 'string' ? ` (${field})` : ''}: ${reason}.`);
      }
      return parsed.data;
    }
  }
}
