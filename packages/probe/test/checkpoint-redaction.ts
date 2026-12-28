import { redactCheckpointHtml, type CheckpointTextCredential } from '../src/core/checkpoint-html.js';
import { createCheckpointValueRedactor } from '../src/core/checkpoint-redaction.js';

export function scanCheckpointHtml(html: string) {
  const formValues = new Set<string>();
  const credentials: CheckpointTextCredential[] = [];
  const result = redactCheckpointHtml(html, formValues, undefined, credentials);
  return { result, credentials, redact: createCheckpointValueRedactor(formValues, credentials) };
}
