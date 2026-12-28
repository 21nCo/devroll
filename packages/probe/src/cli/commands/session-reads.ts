import type { JsonValue } from '../../contracts/envelopes.js';
import { createProbefnError } from '../../contracts/errors.js';
import type { listSessions, readSessionEvents } from '../../core/session-reads.js';
import type { CliCommandResult } from '../index.js';

export async function runSessionListCommand(
  args: string[],
  repoRoot: string,
  read: typeof listSessions,
): Promise<CliCommandResult> {
  const artifactRoot = parseReadFlags(args, ['--artifact-root']).get('--artifact-root');
  const envelope = await read({ repoRoot, ...(artifactRoot !== undefined ? { artifactRoot } : {}) });
  if (!envelope.ok) {
    return { envelope, human: '' };
  }

  const { sessions } = envelope.data as {
    sessions: { sessionId: string; status: string; browser: string; runId: string }[];
  };
  return {
    envelope,
    human: sessions.length === 0
      ? 'No sessions.'
      : sessions.map(({ sessionId, status, browser, runId }) =>
          plainText(`${sessionId}  ${status}  ${browser}  ${runId}`)).join('\n'),
    humanWarnings: envelope.warnings.map(warning => `Warning: ${plainText(warning)}`),
  };
}

export async function runEventsCommand(
  args: string[],
  repoRoot: string,
  read: typeof readSessionEvents,
): Promise<CliCommandResult> {
  const [kind, ...options] = args;
  if (kind !== 'console' && kind !== 'network' && kind !== 'page-errors') {
    throw invalidArgument(`Unknown events subcommand ${plainText(kind ?? '<none>')}.`);
  }

  const flags = parseReadFlags(options, ['--session', '--limit', '--offset', '--artifact-root']);
  const sessionId = flags.get('--session');
  if (sessionId === undefined) {
    throw invalidArgument('Missing required --session flag.');
  }
  const limit = parseIntegerFlag(flags, '--limit', 1, 1000);
  const offset = parseIntegerFlag(flags, '--offset', 0, Number.MAX_SAFE_INTEGER);
  const artifactRoot = flags.get('--artifact-root');
  const envelope = await read({
    repoRoot,
    sessionId,
    kind,
    ...(artifactRoot !== undefined ? { artifactRoot } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(offset !== undefined ? { offset } : {}),
  });
  if (!envelope.ok) {
    return { envelope, human: '' };
  }

  const { events, provenance } = envelope.data as {
    events: JsonValue[];
    provenance: { relativePath: string; lineNumber: number }[];
  };
  return {
    envelope,
    human: events.length === 0
      ? 'No events.'
      : events.map((event, index) => {
          const { relativePath, lineNumber } = provenance[index]!;
          return plainText(`${relativePath}:${lineNumber} ${JSON.stringify(event)}`);
        }).join('\n'),
    humanWarnings: envelope.warnings.map(warning => `Warning: ${plainText(warning)}`),
  };
}

function parseReadFlags(args: string[], allowed: string[]): Map<string, string> {
  const flags = new Map<string, string>();
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index]!;
    if (flag === '--json') {
      continue;
    }
    if (!allowed.includes(flag)) {
      throw invalidArgument(`Unexpected argument ${plainText(flag)}.`);
    }
    if (flags.has(flag)) {
      throw invalidArgument(`Duplicate ${flag} flag.`);
    }
    const value = args[index + 1];
    if (!value || value.startsWith('--')) {
      throw invalidArgument(`Missing value for ${flag}.`);
    }
    flags.set(flag, value);
    index += 1;
  }
  return flags;
}

function parseIntegerFlag(flags: Map<string, string>, flag: string, min: number, max: number): number | undefined {
  const value = flags.get(flag);
  if (value === undefined) {
    return undefined;
  }
  const integer = Number(value);
  if (/[^0-9]/.test(value) || !Number.isSafeInteger(integer) || integer < min || integer > max) {
    throw invalidArgument(`${flag} must be a decimal integer from ${min} through ${max}.`);
  }
  return integer;
}

function invalidArgument(message: string) {
  return createProbefnError({ code: 'E_CONFIG_INVALID', message, retryable: false });
}

function plainText(value: string): string {
  return value.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, character =>
    `\\u{${character.codePointAt(0)!.toString(16)}}`);
}
