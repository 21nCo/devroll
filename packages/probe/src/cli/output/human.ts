import type { JsonValue, ProbefnEnvelope } from '../../contracts/index.js';

export function formatHumanError(envelope: ProbefnEnvelope<JsonValue>): string {
  if (envelope.ok) {
    return '';
  }

  const { code, message, details } = envelope.error;
  const lines = [`${code}: ${message}`];
  if (code === 'E_ASSERTION_FAILED') {
    if (typeof details?.checkpointId === 'string') lines.push(`Checkpoint: ${details.checkpointId}`);
    if (typeof details?.reportPath === 'string') lines.push(`Report: ${details.reportPath}`);
  }
  return lines.join('\n');
}

export async function writeHumanOutput(
  stream: NodeJS.WritableStream,
  value: string,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    stream.write(`${value}\n`, (error) => {
      if (error) {
        reject(error);
        return;
      }

      resolve();
    });
  });
}
