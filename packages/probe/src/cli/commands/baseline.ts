import { createProbefnError } from '../../contracts/index.js';
import { compareVisualBaseline, recordVisualBaseline } from '../../mcp-server/index.js';

import { expectSuccess, getFlagValue, requireFlag } from '../command-helpers.js';
import type { CliCommandContext, CliCommandResult } from '../index.js';

export async function runBaselineCommand(
  args: string[],
  context: CliCommandContext,
): Promise<CliCommandResult> {
  switch (args[0]) {
    case 'record':
      return handleRecord(args.slice(1), context);
    case 'compare':
      return handleCompare(args.slice(1), context);
    default:
      throw createProbefnError({
        code: 'E_CONFIG_INVALID',
        message: `Unknown baseline subcommand ${args[0] ?? '<none>'}.`,
        retryable: false,
      });
  }
}

async function handleRecord(
  args: string[],
  context: CliCommandContext,
): Promise<CliCommandResult> {
  const envelope = await recordVisualBaseline(context.runtime, {
    sessionId: requireFlag(args, '--session', 'Missing required --session flag.'),
    checkpointId: requireFlag(args, '--checkpoint', 'Missing required --checkpoint flag.'),
    key: requireFlag(args, '--key', 'Missing required --key flag.'),
    ...(getFlagValue(args, '--config') ? { configPath: getFlagValue(args, '--config')! } : {}),
  });
  const success = expectSuccess(envelope);
  const data = success.data as {
    baselineKey: string;
  };
  return {
    envelope,
    human: data.baselineKey,
  };
}

async function handleCompare(
  args: string[],
  context: CliCommandContext,
): Promise<CliCommandResult> {
  const envelope = await compareVisualBaseline(context.runtime, {
    sessionId: requireFlag(args, '--session', 'Missing required --session flag.'),
    checkpointId: requireFlag(args, '--checkpoint', 'Missing required --checkpoint flag.'),
    key: requireFlag(args, '--key', 'Missing required --key flag.'),
    ...(getFlagValue(args, '--config') ? { configPath: getFlagValue(args, '--config')! } : {}),
  });
  const success = expectSuccess(envelope);
  const data = success.data as {
    status: string;
  };
  return {
    envelope,
    human: data.status,
  };
}
