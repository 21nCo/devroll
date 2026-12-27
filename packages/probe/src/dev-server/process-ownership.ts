import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { matchesProcessIdentity, processBirthSignature, processGroupStatus, processIdentityStatus } from '@devroll/dev/processes';

import { createProbefnError } from '../contracts/errors.js';

export interface DevServerProcess {
  pid: number;
  birthSignature: string;
}

const execFileAsync = promisify(execFile);

async function groupMembers(group: number): Promise<number[]> {
  const { stdout } = await execFileAsync('/bin/ps', ['-A', '-o', 'pid=,pgid='], {
    env: { LC_ALL: 'C' }, timeout: 1000, maxBuffer: 4 * 1024 * 1024,
  });
  const members: number[] = [];
  for (const line of stdout.trim().split('\n')) {
    const row = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (!row) throw new Error('Unexpected process group listing.');
    const pid = Number(row[1]);
    if (pid > 1 && pid !== group && Number(row[2]) === group) members.push(pid);
  }
  return members;
}

export function staleDevServer(pid: number, reason: string) {
  return createProbefnError({ code: 'E_INTERNAL', message: `Stale dev server record for PID ${pid}: ${reason}.`,
    retryable: false, details: { pid } });
}

/** Save witnesses while the verified leader can still establish ownership of its group. */
export async function snapshotDevServerGroup(owner: DevServerProcess): Promise<DevServerProcess[]> {
  if (process.platform === 'win32') return [];
  try {
    const members: DevServerProcess[] = [];
    for (const pid of await groupMembers(owner.pid)) {
      const birthSignature = await processBirthSignature(pid);
      if (birthSignature) members.push({ pid, birthSignature });
    }
    if (!members.length) return members;
    const remaining = new Set(await groupMembers(owner.pid));
    if (!await matchesProcessIdentity(owner.pid, owner.birthSignature)) return [];
    return members.filter(member => remaining.has(member.pid));
  } catch {
    // A verified leader can still authorize a group signal. Without either
    // the leader or a witness, a subsequent group signal must be refused.
    return [];
  }
}

/** Signal the verified group or, after its leader exits, only verified original members. */
export async function signalDevServer(
  owner: DevServerProcess, signal: NodeJS.Signals, witnesses: readonly DevServerProcess[] = [],
): Promise<boolean> {
  const { pid, birthSignature } = owner;
  const send = (target: number) => {
    try { return process.kill(target, signal); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      return false;
    }
  };
  if (await matchesProcessIdentity(pid, birthSignature)) return send(process.platform === 'win32' ? pid : -pid);
  if (process.platform === 'win32' || witnesses.length === 0) return false;
  if (await processIdentityStatus(pid, birthSignature) !== 'exited') return false;
  const members = new Set(await groupMembers(pid));
  let signalled = false;
  for (const member of witnesses) {
    if (members.has(member.pid) && await matchesProcessIdentity(member.pid, member.birthSignature) && send(member.pid)) signalled = true;
  }
  return signalled;
}

export async function stopRecordedDevServer(pid: number, birthSignature: string | undefined, timeoutMs: number): Promise<void> {
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error('Invalid dev server PID in the run manifest.');
  if (typeof birthSignature !== 'string' || !birthSignature) throw staleDevServer(pid, 'the birth signature is missing');
  const status = () => processGroupStatus(pid, birthSignature);
  const initial = await status();
  if (initial === 'exited') return;
  if (initial !== 'running') throw staleDevServer(pid, 'the recorded process identity could not be verified');

  const owner = { pid, birthSignature };
  const gone = async () => {
    const current = await status();
    return current === 'exited' || current === 'identity-mismatch';
  };
  const waitForExit = async () => {
    const deadline = Date.now() + timeoutMs;
    do {
      if (await gone()) return true;
      await delay(Math.min(50, Math.max(1, deadline - Date.now())));
    } while (Date.now() < deadline);
    return gone();
  };

  const witnesses = await snapshotDevServerGroup(owner);
  if (!await signalDevServer(owner, 'SIGTERM')) {
    if (await status() === 'exited') return;
    throw staleDevServer(pid, 'the recorded process identity changed before SIGTERM');
  }
  if (await waitForExit()) return;
  if (!await signalDevServer(owner, 'SIGKILL', witnesses) && !await gone()) {
    throw staleDevServer(pid, 'the recorded process group could not be verified before SIGKILL');
  }
  if (!await waitForExit()) throw new Error(`Dev server PID ${pid} did not exit after SIGKILL.`);
}
