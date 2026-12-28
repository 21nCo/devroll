import { ProcessError, processGroupStatus, stopProcessGroup, type ProcessOwnerIdentity } from '@devroll/dev/processes';

import { createProbefnError } from '../contracts/errors.js';

export function staleDevServer(pid: number, reason: string) {
  return createProbefnError({ code: 'E_INTERNAL', message: `Stale dev server record for PID ${pid}: ${reason}.`,
    retryable: false, details: { pid } });
}

export async function stopRecordedDevServer(pid: number, birthSignature: string | undefined, timeoutMs: number): Promise<void> {
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error('Invalid dev server PID in the run manifest.');
  if (typeof birthSignature !== 'string' || !birthSignature) throw staleDevServer(pid, 'the birth signature is missing');
  const status = await processGroupStatus(pid, birthSignature);
  if (status === 'exited' || status === 'identity-mismatch') return;
  if (status !== 'running') throw unverifiedDevServer(pid);
  await stopDevServerGroup({ pid, birthSignature }, timeoutMs);
}

const unverifiedDevServer = (pid: number) => staleDevServer(pid, 'the recorded process identity could not be verified');

/** Stop a dev server and everything it started. `leaderUnreaped` lets a caller that still owns the child establish its identity. */
export async function stopDevServerGroup(owner: ProcessOwnerIdentity, timeoutMs: number, leaderUnreaped?: () => boolean): Promise<void> {
  const { pid } = owner;
  try {
    await stopProcessGroup(owner, 'Dev server', timeoutMs, ...(leaderUnreaped ? [{ ownGroup: { leaderUnreaped } }] : []));
  } catch (error) {
    if (error instanceof ProcessError) {
      if (error.code === 'DEVFN_PROCESS_IDENTITY_UNVERIFIED') throw unverifiedDevServer(pid);
      if (error.code === 'DEVFN_PROCESS_STOP_FAILED') {
        throw createProbefnError({ code: 'E_INTERNAL', message: `Dev server PID ${pid} did not exit after SIGKILL.`, cause: error });
      }
    }
    throw error;
  }
}
