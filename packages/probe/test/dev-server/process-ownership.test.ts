import { afterEach, expect, it, vi } from 'vitest';
import { ProcessError } from '@devroll/dev/processes';
import { stopRecordedDevServer } from '../../src/dev-server/process-ownership.js';

const { processGroupStatus, stopProcessGroup } = vi.hoisted(() => ({
  processGroupStatus: vi.fn(),
  stopProcessGroup: vi.fn(),
}));

vi.mock('@devroll/dev/processes', async importOriginal => ({
  ...await importOriginal<typeof import('@devroll/dev/processes')>(),
  processGroupStatus,
  stopProcessGroup,
}));

const pid = 12345;
const birthSignature = 'test:leader';

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

it.each(['identity-mismatch', 'exited'])('accepts a group that is gone (%s) without signalling', async status => {
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
  processGroupStatus.mockResolvedValue(status);
  await expect(stopRecordedDevServer(pid, birthSignature, 100)).resolves.toBeUndefined();
  expect(stopProcessGroup).not.toHaveBeenCalled();
  expect(kill).not.toHaveBeenCalled();
});

it('refuses a legacy record before checking or signalling its PID', async () => {
  await expect(stopRecordedDevServer(pid, undefined, 100)).rejects.toThrow(/stale.*12345.*birth signature is missing/i);
  expect(processGroupStatus).not.toHaveBeenCalled();
  expect(stopProcessGroup).not.toHaveBeenCalled();
});

it('refuses an unverified identity before delegating the stop', async () => {
  processGroupStatus.mockResolvedValue('unverified');
  await expect(stopRecordedDevServer(pid, birthSignature, 100)).rejects.toMatchObject({
    code: 'E_INTERNAL', message: expect.stringMatching(/stale.*12345.*could not be verified/i),
  });
  expect(stopProcessGroup).not.toHaveBeenCalled();
});

it('passes the recorded group identity and deadline to Dev', async () => {
  processGroupStatus.mockResolvedValue('running');
  await stopRecordedDevServer(pid, birthSignature, 100);
  expect(stopProcessGroup).toHaveBeenCalledExactlyOnceWith({ pid, birthSignature }, 'Dev server', 100);
});

it.each([
  ['DEVFN_PROCESS_IDENTITY_UNVERIFIED', /stale.*12345.*could not be verified/i],
  ['DEVFN_PROCESS_STOP_FAILED', /Dev server PID 12345 did not exit after SIGKILL/],
] as const)('maps %s to the Probe error envelope', async (code, message) => {
  processGroupStatus.mockResolvedValue('running');
  stopProcessGroup.mockRejectedValue(new ProcessError(code, 'Test stop failed'));
  await expect(stopRecordedDevServer(pid, birthSignature, 100)).rejects.toMatchObject({
    code: 'E_INTERNAL', message: expect.stringMatching(message), retryable: false,
  });
});
