import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createProbefnError,
  toErrorEnvelope,
  type JsonValue,
  type ProbefnEnvelope,
} from '../contracts/index.js';
import { runMcpCli, ProbefnRuntime } from '../mcp-server/index.js';

import { runAuthCommand } from './commands/auth.js';
import { runBrowsersCommand } from './commands/browsers.js';
import { runBaselineCommand } from './commands/baseline.js';
import { runCheckpointCommand } from './commands/checkpoint.js';
import { runDesignCommand } from './commands/design.js';
import { runPageCommand } from './commands/page.js';
import { runReportCommand } from './commands/report.js';
import { runFlowCommand } from './commands/flow.js';
import { runSessionCommand } from './commands/session.js';
import { runEventsCommand, runSessionListCommand } from './commands/session-reads.js';
import { writeJsonEnvelope } from './output/json.js';
import { formatHumanError, writeHumanOutput } from './output/human.js';

export const CLI_PACKAGE_NAME = '@devroll/probe';

const HELP_TEXT = `Devroll Probe captures browser evidence for web apps

Usage: devroll probe <command> [options]

Commands:
  session     start, stop and list browser sessions
  events      read recorded console, network or page-error events
  page        open, find and act on page elements
  checkpoint  capture evidence checkpoints
  audit       run design audits
  baseline    manage visual baselines
  report      export session reports
  auth        save auth profiles
  run         run flow files
  browsers    install browsers (devroll probe browsers install [--with-deps] [--dry-run])
  mcp         serve the MCP tools (devroll probe mcp serve --stdio)

Options:
  --json      emit the canonical JSON envelope (not for browsers install, which prints the installer's text)
  --help      show this help

Browsers are not downloaded when Devroll is installed. Run
  devroll probe browsers install
once before starting a browser session.

The MCP server opens http, https, file, data and about addresses. A local page
can load files only from the folder where the server started, and only in
Chromium and WebKit.

  devroll probe session start --config devroll.probe.config.ts
  devroll probe session list [--artifact-root PATH]
  devroll probe events console|network|page-errors --session ID [--limit N] [--offset N] [--artifact-root PATH]
`;

export interface CliIo {
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
}

export interface CliCommandContext {
  repoRoot: string;
  runtime: ProbefnRuntime;
}

export interface CliCommandResult {
  envelope: ProbefnEnvelope<JsonValue>;
  human: string;
  humanWarnings?: string[];
}

export async function executeCli(
  args: string[] = process.argv.slice(2),
  options: {
    repoRoot?: string;
    env?: NodeJS.ProcessEnv;
    io?: CliIo;
    signal?: AbortSignal;
  } = {},
): Promise<number> {
  const requestedRoot = path.resolve(options.repoRoot ?? process.cwd());
  // Every command works on the real path. A folder that cannot be resolved is reported by the command itself.
  const repoRoot = await realpath(requestedRoot).catch(() => requestedRoot);
  const io = options.io ?? {
    stdout: process.stdout,
    stderr: process.stderr,
  };
  const json = args.includes('--json');

  try {
    if (args[0] === 'help' || args.includes('--help')) {
      await writeHumanOutput(io.stdout, HELP_TEXT.trimEnd());
      return 0;
    }

    if (args[0] === 'browsers') {
      return await runBrowsersCommand(args.slice(1), { cwd: repoRoot, io, ...(options.signal ? { signal: options.signal } : {}) });
    }

    if (args[0] === 'mcp') {
      await runMcpCli(args.slice(1), { repoRoot, io, env: options.env ?? process.env, ...(options.signal ? { signal: options.signal } : {}) });
      return 0;
    }

    const context: CliCommandContext = {
      repoRoot,
      runtime: new ProbefnRuntime(repoRoot, undefined, { configuration: 'command-line' }),
    };

    const result = await context.runtime.withRequestSignal(options.signal, () => dispatchCommand(args, context, requestedRoot));

    if (json) {
      const target = result.envelope.ok ? io.stdout : io.stderr;
      await writeJsonEnvelope(target, result.envelope);
    } else if (result.envelope.ok) {
      await writeHumanOutput(io.stdout, result.human);
      for (const warning of result.humanWarnings ?? []) {
        await writeHumanOutput(io.stderr, warning);
      }
    } else {
      await writeHumanOutput(io.stderr, formatHumanError(result.envelope));
    }

    return result.envelope.ok ? 0 : mapExitCode(result.envelope);
  } catch (error) {
    const envelope = toErrorEnvelope(error) as ProbefnEnvelope<JsonValue>;
    if (json) {
      await writeJsonEnvelope(io.stderr, envelope);
    } else {
      await writeHumanOutput(io.stderr, formatHumanError(envelope));
    }
    return mapExitCode(envelope);
  }
}

/** `requestedRoot` is the path as the caller wrote it, which an absolute `--artifact-root` can start with. */
async function dispatchCommand(args: string[], context: CliCommandContext, requestedRoot: string): Promise<CliCommandResult> {
  const { repoRoot } = context;
  context.runtime.operationSignal()?.throwIfAborted();
  switch (args[0]) {
    case 'session':
      if (args[1] === 'list') {
        const { listSessions } = await import('../core/session-reads.js');
        return runSessionListCommand(args.slice(2), requestedRoot, listSessions);
      }
      return runSessionCommand(args.slice(1), context);
    case 'events': {
      const { readSessionEvents } = await import('../core/session-reads.js');
      return runEventsCommand(args.slice(1), requestedRoot, readSessionEvents);
    }
    case 'page':
      return runPageCommand(args.slice(1), context);
    case 'checkpoint':
      return runCheckpointCommand(args.slice(1), context);
    case 'audit':
      return runDesignCommand(args.slice(1), context);
    case 'baseline':
      return runBaselineCommand(args.slice(1), context);
    case 'report':
      return runReportCommand(args.slice(1), context);
    case 'auth':
      return runAuthCommand(args.slice(1), context);
    case 'run':
      return runFlowCommand(args.slice(1), context);
    default:
      throw createProbefnError({
        code: 'E_CONFIG_INVALID',
        message: `Unknown CLI command ${args[0] ?? '<none>'}.`,
        retryable: false,
      });
  }
}

function mapExitCode(envelope: ProbefnEnvelope<JsonValue>): number {
  if (envelope.ok) {
    return 0;
  }

  switch (envelope.error.code) {
    case 'E_CONFIG_INVALID':
    case 'E_MCP_INVALID_ARGS':
      return 2;
    case 'E_SESSION_NOT_FOUND':
    case 'E_AUTH_PROFILE_NOT_FOUND':
    case 'E_ACTION_TARGET_NOT_FOUND':
    case 'E_ACTION_AMBIGUOUS':
    case 'E_ACTION_NOT_INTERACTABLE':
    case 'E_BASELINE_NOT_FOUND':
      return 3;
    default:
      return 1;
  }
}

async function main(): Promise<void> {
  const exitCode = await executeCli();
  process.exit(exitCode);
}

function isEntrypoint(): boolean {
  return process.argv[1] !== undefined
    && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
}

if (isEntrypoint()) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : 'Unknown CLI error.';
    process.stderr.write(`${message}\n`);
    process.exit(1);
  });
}
