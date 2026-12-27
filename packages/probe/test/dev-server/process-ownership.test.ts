import { afterEach, describe, expect, it, vi } from 'vitest';
import { signalDevServer, snapshotDevServerGroup, stopRecordedDevServer } from '../../src/dev-server/process-ownership.js';

const { list, status, matches, birth, identity } = vi.hoisted(() => ({
  list: vi.fn(),
  status: vi.fn(),
  matches: vi.fn(),
  birth: vi.fn(),
  identity: vi.fn(),
}));

vi.mock('node:child_process', () => ({
  execFile: (_file: string, _args: string[], _options: unknown, callback: (error: null, output: { stdout: string }) => void) =>
    callback(null, { stdout: list() }),
}));
vi.mock('@devroll/dev/processes', () => ({
  processGroupStatus: status,
  matchesProcessIdentity: matches,
  processBirthSignature: birth,
  processIdentityStatus: identity,
}));

const leader = { pid: 12345, birthSignature: 'test:leader' };
const member = { pid: 12346, birthSignature: 'test:member' };

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe.skipIf(process.platform === 'win32')('detached dev server groups', () => {
  it('uses a verified original member when the leader exits before escalation', async () => {
    list.mockReturnValueOnce('12345 12345\n12346 12345\n').mockReturnValue('12346 12345\n');
    birth.mockResolvedValue(member.birthSignature);
    matches.mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    identity.mockResolvedValue('exited');
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);

    const witnesses = await snapshotDevServerGroup(leader);
    expect(witnesses).toEqual([member]);
    expect(await signalDevServer(leader, 'SIGKILL', witnesses)).toBe(true);
    expect(matches).toHaveBeenLastCalledWith(member.pid, member.birthSignature);
    expect(kill).toHaveBeenCalledExactlyOnceWith(member.pid, 'SIGKILL');
  });

  it('never signals a group when its putative witness was reused', async () => {
    list.mockReturnValue('12346 12345\n');
    matches.mockResolvedValue(false);
    identity.mockResolvedValue('exited');
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);

    expect(await signalDevServer(leader, 'SIGKILL', [member])).toBe(false);
    expect(matches).toHaveBeenLastCalledWith(member.pid, member.birthSignature);
    expect(kill).not.toHaveBeenCalled();
  });

  it('rechecks the leader before SIGKILL and refuses to complete a still-unverified stop', async () => {
    list.mockReturnValue('12345 12345\n');
    status.mockResolvedValue('running');
    matches.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);

    await expect(stopRecordedDevServer(leader.pid, leader.birthSignature, 1)).rejects.toThrow(/stale.*12345.*SIGKILL/i);
    expect(matches.mock.calls).toEqual([
      [leader.pid, leader.birthSignature],
      [leader.pid, leader.birthSignature],
    ]);
    expect(kill).toHaveBeenCalledExactlyOnceWith(-leader.pid, 'SIGTERM');
  });
});
