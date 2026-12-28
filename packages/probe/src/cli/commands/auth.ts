import { createProbefnError } from '../../contracts/index.js';
import { saveAuthProfile } from '../../mcp-server/index.js';

import { expectSuccess, requireFlag } from '../command-helpers.js';
import type { CliCommandContext, CliCommandResult } from '../index.js';

export async function runAuthCommand(
  args: string[],
  context: CliCommandContext,
): Promise<CliCommandResult> {
  if (args[0] !== 'profile' || args[1] !== 'save') {
    throw createProbefnError({
      code: 'E_CONFIG_INVALID',
      message: `Unknown auth command ${args.join(' ') || '<none>'}.`,
      retryable: false,
    });
  }

  const sessionId = requireFlag(args.slice(2), '--session', 'Missing required --session flag.');
  const profileId = requireFlag(args.slice(2), '--profile', 'Missing required --profile flag.');
  const envelope = await saveAuthProfile(context.runtime, {
    sessionId,
    profileId,
  });
  const data = expectSuccess(envelope).data as {
    storageStatePath: string;
  };

  return {
    envelope,
    human: data.storageStatePath,
  };
}
