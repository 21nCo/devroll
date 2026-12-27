import { createProbefnError } from '../../contracts/index.js';
import { createCheckpointFromSession } from '../../mcp-server/index.js';

import { expectSuccess, getFlagValue, requireFlag } from '../command-helpers.js';
import type { CliCommandContext, CliCommandResult } from '../index.js';

export async function runCheckpointCommand(
  args: string[],
  context: CliCommandContext,
): Promise<CliCommandResult> {
  if (args[0] !== 'create') {
    throw createProbefnError({
      code: 'E_CONFIG_INVALID',
      message: `Unknown checkpoint subcommand ${args[0] ?? '<none>'}.`,
      retryable: false,
    });
  }

  const sessionId = requireFlag(args, '--session', 'Missing required --session flag.');
  const name = requireFlag(args, '--name', 'Missing required --name flag.');
  const cap = getFlagValue(args, '--artifact-cap-bytes');
  const artifactCapBytes = cap === undefined ? undefined : Number(cap);
  if (args.includes('--artifact-cap-bytes') && (artifactCapBytes === undefined || !Number.isSafeInteger(artifactCapBytes) || artifactCapBytes < 0)) {
    throw createProbefnError({ code: 'E_CONFIG_INVALID', message: '--artifact-cap-bytes requires a non-negative safe integer.', retryable: false });
  }
  const includeVideo = args.includes('--include-video');
  const envelope = await createCheckpointFromSession(context.runtime, {
    sessionId,
    name,
    ...(artifactCapBytes !== undefined ? { artifactCapBytes } : {}),
    ...(includeVideo ? { includeVideo: true } : {}),    ...(args.includes('--include-trace') ? { includeTrace: true } : {}),
    ...(args.includes('--include-styles') ? { includeStyles: true } : {}),
  });
  const success = expectSuccess(envelope);
  const data = success.data as {
    checkpointId: string;
  };

  return {
    envelope: success,
    human: data.checkpointId,
  };
}
