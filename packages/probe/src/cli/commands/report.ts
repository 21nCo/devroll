import { createProbefnError } from '../../contracts/index.js';
import { exportSessionReport } from '../../mcp-server/index.js';

import { expectSuccess, getFlagValue, requireFlag } from '../command-helpers.js';
import type { CliCommandContext, CliCommandResult } from '../index.js';

export async function runReportCommand(
  args: string[],
  context: CliCommandContext,
): Promise<CliCommandResult> {
  if (args[0] !== 'export') {
    throw createProbefnError({
      code: 'E_CONFIG_INVALID',
      message: `Unknown report subcommand ${args[0] ?? '<none>'}.`,
      retryable: false,
    });
  }

  const format = parseReportFormat(getFlagValue(args.slice(1), '--format') ?? 'json');
  const envelope = await exportSessionReport(context.runtime, {
    sessionId: requireFlag(args.slice(1), '--session', 'Missing required --session flag.'),
    format,
    ...(args.includes('--artifact-only') ? { artifactOnly: true } : {}),
  });
  const success = expectSuccess(envelope);
  const data = success.data as {
    reportPath: string;
  };
  return {
    envelope,
    human: data.reportPath,
  };
}

function parseReportFormat(value: string): 'json' | 'markdown' {
  if (value === 'json' || value === 'markdown') {
    return value;
  }

  throw createProbefnError({
    code: 'E_CONFIG_INVALID',
    message: `Unsupported report format ${value}. Expected json or markdown.`,
    retryable: false,
  });
}
