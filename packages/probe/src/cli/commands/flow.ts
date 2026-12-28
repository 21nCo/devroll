import { createProbefnError } from '../../contracts/index.js';
import { runFlow } from '../../mcp-server/index.js';

import { requireFlag } from '../command-helpers.js';
import type { CliCommandContext, CliCommandResult } from '../index.js';

export async function runFlowCommand(
  args: string[],
  context: CliCommandContext,
): Promise<CliCommandResult> {
  if (args[0] !== 'flow') {
    throw createProbefnError({
      code: 'E_CONFIG_INVALID',
      message: `Unknown run subcommand ${args[0] ?? '<none>'}.`,
      retryable: false,
    });
  }

  const sessionId = requireFlag(args.slice(1), '--session', 'Missing required --session flag.');
  const file = requireFlag(args.slice(1), '--file', 'Missing required --file flag.');
  const envelope = await runFlow(context.runtime, {
    sessionId,
    file,
  });

  return {
    envelope,
    human: file,
  };
}
