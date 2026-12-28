import type { JsonObject, JsonValue } from './envelopes.js';
import type { FlowExpectStep } from './flow-expect-schema.js';

export type { BrowserFlow, BrowserFlowStep, FlowExpectStep } from './flow-expect-schema.js';

export const FLOW_ASSERTION_SINK = 'assertions';
export const FLOW_ASSERTION_TEXT_LIMIT = 200;
export const FLOW_ASSERTION_EVENT_LIMIT = 20;

export type FlowAssertionEvent = {
  relativePath: string;
  lineNumber: number;
};

export type FlowAssertion = {
  stepIndex: number;
  command: FlowExpectStep['command'];
  expected: JsonObject;
  actual: JsonValue;
  passed: boolean;
  evidence: {
    checkpointId?: string;
    events?: FlowAssertionEvent[];
  };
};
