import type { ReviewRequest, ReviewRequestItem } from "diffpanel";
import type { BasisCheck, ItemBasisCheck } from "./git-basis.js";

export const LINEAR_KEY_VARIABLE = "DIFFPANEL_LINEAR_API_KEY";
export const LINEAR_TIMEOUT_MS = 10_000;
export const LINEAR_BATCH_SIZE = 50;
const LINEAR_ENDPOINT = "https://api.linear.app/graphql";
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

type LinearBasis = Extract<ReviewRequestItem["basis"][number], { kind: "linear" }>;

export interface LinearOptions {
  /** The read-only key, read once from `DIFFPANEL_LINEAR_API_KEY` when the host starts. */
  apiKey?: string;
  /** Replaces `fetch`, so tests never reach the network. */
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/** Reads the key from the environment. Blank counts as no key. */
export function linearKeyFromEnvironment(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const key = env[LINEAR_KEY_VARIABLE]?.trim();
  return key ? key : undefined;
}

// A team key and number (`ROLL-153`), or the issue's UUID.
const issueReference = /^(?:[A-Za-z][A-Za-z0-9]*-\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

class LinearError extends Error {}

/** Names a failure without echoing anything the server sent back, and never the key. */
function describe(error: unknown, signal: AbortSignal | undefined, timedOut: AbortSignal): string {
  if (error instanceof LinearError) return error.message;
  if (timedOut.aborted) return "Linear did not answer within the time limit.";
  if (signal?.aborted) return "The check was cancelled.";
  return "Linear could not be reached.";
}

async function post(body: unknown, options: LinearOptions, signal: AbortSignal | undefined): Promise<unknown> {
  const timedOut = AbortSignal.timeout(options.timeoutMs ?? LINEAR_TIMEOUT_MS);
  try {
    const response = await (options.fetch ?? fetch)(LINEAR_ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: options.apiKey! },
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, timedOut]) : timedOut,
      redirect: "error",
    });
    if (response.status === 401 || response.status === 403) throw new LinearError("Linear refused the key.");
    if (!response.ok) throw new LinearError(`Linear answered HTTP ${response.status}.`);
    const raw = await response.text();
    if (raw.length > MAX_RESPONSE_BYTES) throw new LinearError("Linear's answer was too large.");
    try {
      return JSON.parse(raw);
    } catch {
      throw new LinearError("Linear's answer was not JSON.");
    }
  } catch (error) {
    throw new LinearError(describe(error, signal, timedOut));
  }
}

interface Answer {
  data: Record<string, { updatedAt?: unknown } | null>;
  /** Alias names Linear reported an error for. */
  failed: Set<string>;
  /** True when Linear reported an error that names no alias. */
  general: boolean;
}

interface GraphqlBody {
  data?: Answer["data"] | null;
  errors?: Array<{ path?: unknown[]; extensions?: { type?: unknown } }>;
}

async function query(
  aliases: string[], references: string[], options: LinearOptions, signal: AbortSignal | undefined,
): Promise<Answer> {
  const variables = Object.fromEntries(aliases.map((alias, index) => [alias, references[index]]));
  const text = `query(${aliases.map((alias) => `$${alias}: String!`).join(", ")}) {${
    aliases.map((alias) => ` ${alias}: issue(id: $${alias}) { updatedAt }`).join("")} }`;
  const body = await post({ query: text, variables }, options, signal) as GraphqlBody | null;
  const errors = Array.isArray(body?.errors) ? body.errors : [];
  if (errors.some((error) => error?.extensions?.type === "authentication error")) throw new LinearError("Linear refused the key.");
  const failed = new Set<string>();
  let general = false;
  for (const error of errors) {
    const alias = Array.isArray(error?.path) ? error.path[0] : undefined;
    if (typeof alias === "string" && aliases.includes(alias)) failed.add(alias);
    else general = true;
  }
  const data = body?.data && typeof body.data === "object" ? body.data : null;
  if (!data && !errors.length) throw new LinearError("Linear's answer had no data.");
  return { data: data ?? {}, failed, general };
}

/**
 * Compares each Linear basis with the issue's current `updatedAt`. An item is stale when an issue
 * changed after its basis. With no key, or when Linear fails, the basis is "not re-checked", never stale.
 */
export async function checkLinearBases(
  request: ReviewRequest, options: LinearOptions, signal?: AbortSignal,
): Promise<ItemBasisCheck[]> {
  const items = request.items.filter((item) => item.basis.some(({ kind }) => kind === "linear"));
  const linearBases = (item: ReviewRequestItem) => item.basis.filter((basis): basis is LinearBasis => basis.kind === "linear");
  const key = (issue: string) => issue.toUpperCase();

  const references = new Map<string, string>();
  for (const item of items) {
    for (const { issue } of linearBases(item)) if (issueReference.test(issue)) references.set(key(issue), issue);
  }
  const updated = new Map<string, number>();
  const unreadable = new Map<string, string>();
  if (options.apiKey) {
    const wanted = [...references.entries()];
    const batches: Array<typeof wanted> = [];
    for (let start = 0; start < wanted.length; start += LINEAR_BATCH_SIZE) batches.push(wanted.slice(start, start + LINEAR_BATCH_SIZE));
    await Promise.all(batches.map(async (batch) => {
      const aliases = batch.map((_, index) => `i${index}`);
      try {
        const answer = await query(aliases, batch.map(([, issue]) => issue), options, signal);
        batch.forEach(([id], index) => {
          const alias = aliases[index]!;
          const stamp = answer.data[alias]?.updatedAt;
          const time = typeof stamp === "string" ? Date.parse(stamp) : Number.NaN;
          if (!Number.isNaN(time)) updated.set(id, time);
          else if (answer.failed.has(alias) || answer.data[alias] === null) unreadable.set(id, "Linear has no issue by this name for this key.");
          else unreadable.set(id, answer.general ? "Linear reported an error." : "Linear's answer did not include this issue.");
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : "Linear could not be checked.";
        for (const [id] of batch) unreadable.set(id, reason);
      }
    }));
  }

  return items.map((item) => {
    const checks = linearBases(item).map((basis): BasisCheck => {
      const base = { issue: basis.issue };
      const notChecked = (reason: string): BasisCheck => ({ ...base, status: "not-rechecked", reason });
      if (!issueReference.test(basis.issue)) return notChecked("The basis is not a Linear issue identifier.");
      if (!options.apiKey) return notChecked("No Linear key.");
      const id = key(basis.issue);
      const current = updated.get(id);
      if (current === undefined) return notChecked(unreadable.get(id) ?? "Linear could not be checked.");
      const recorded = Date.parse(basis.updatedAt);
      if (Number.isNaN(recorded)) return notChecked("The recorded time is not a date.");
      return current > recorded ? { ...base, status: "stale" } : { ...base, status: "current" };
    });
    const status = checks.some((entry) => entry.status === "stale") ? "stale"
      : checks.some((entry) => entry.status === "not-rechecked") ? "not-rechecked" : "current";
    return { itemId: item.id, status, covered: linearBases(item).length === item.basis.length, checks };
  });
}

export interface LinearProbe {
  ok: boolean;
  /** Why the probe failed. Never contains the key. */
  reason?: string;
}

/** `diffpanel doctor --linear`: reads one issue to show whether the key works. */
export async function probeLinear(options: LinearOptions, signal?: AbortSignal): Promise<LinearProbe> {
  if (!options.apiKey) return { ok: false, reason: `${LINEAR_KEY_VARIABLE} is not set.` };
  try {
    const body = await post({ query: "{ issues(first: 1) { nodes { identifier } } }" }, options, signal) as
      { data?: { issues?: { nodes?: unknown } }; errors?: unknown[] } | null;
    if (body?.errors?.length || !Array.isArray(body?.data?.issues?.nodes)) {
      return { ok: false, reason: "Linear did not return an issue list." };
    }
    return body.data.issues.nodes.length ? { ok: true } : { ok: false, reason: "The key can read no issue." };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : "Linear could not be reached." };
  }
}
