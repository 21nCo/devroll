import { ProcessError, processGroupStatus, stopProcessGroup } from '@devroll/dev/processes';

import { createProbefnError } from '../contracts/errors.js';

export function staleDevServer(pid: number, reason: string) {
  return createProbefnError({ code: 'E_INTERNAL', message: `Stale dev server record for PID ${pid}: ${reason}.`,
    retryable: false, details: { pid } });
}

export async function stopRecordedDevServer(pid: number, birthSignature: string | undefined, timeoutMs: number): Promise<void> {
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error('Invalid dev server PID in the run manifest.');
  if (typeof birthSignature !== 'string' || !birthSignature) throw staleDevServer(pid, 'the birth signature is missing');
  const unverified = () => staleDevServer(pid, 'the recorded process identity could not be verified');
  const status = await processGroupStatus(pid, birthSignature);
  if (status === 'exited' || status === 'identity-mismatch') return;
  if (status !== 'running') throw unverified();

  try {
    await stopProcessGroup({ pid, birthSignature }, 'Dev server', timeoutMs);
  } catch (error) {
    if (error instanceof ProcessError) {
      if (error.code === 'DEVFN_PROCESS_IDENTITY_UNVERIFIED') throw unverified();
      if (error.code === 'DEVFN_PROCESS_STOP_FAILED') {
        throw createProbefnError({ code: 'E_INTERNAL', message: `Dev server PID ${pid} did not exit after SIGKILL.`, cause: error });
      }
    }
    throw error;
  }
}
