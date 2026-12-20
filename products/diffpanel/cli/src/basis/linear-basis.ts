import { isDecisionItem, type ReviewDecisionItem, type ReviewRequest } from "diffpanel";
import type { BasisCheck, ItemBasisCheck } from "./git-basis.js";

export const LINEAR_KEY_VARIABLE = "DIFFPANEL_LINEAR_API_KEY";
export const LINEAR_TIMEOUT_MS = 10_000;
export const LINEAR_BATCH_SIZE = 50;
const LINEAR_ENDPOINT = "https://api.linear.app/graphql";
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

type LinearBasis = Extract<ReviewDecisionItem["basis"][number], { kind: "linear" }>;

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

/** One time limit, started when a check begins and shared by every request in it. */
const deadlineOf = (options: LinearOptions) => AbortSignal.timeout(options.timeoutMs ?? LINEAR_TIMEOUT_MS);

async function post(
  body: unknown, options: LinearOptions, signal: AbortSignal | undefined, timedOut = deadlineOf(options),
): Promise<unknown> {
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
  /** Current `updatedAt` by upper-cased identifier and by id, for the issues the key can read. */
  found: Map<string, number>;
}

interface GraphqlBody {
  data?: {
    issues?: { nodes?: Array<{ id?: unknown; identifier?: unknown; updatedAt?: unknown }> };
    issue?: { updatedAt?: unknown } | null;
  } | null;
  errors?: Array<{ message?: unknown; extensions?: { code?: unknown; type?: unknown } }>;
}

const reference = /^([A-Za-z][A-Za-z0-9]*)-(\d+)$/;

/**
 * One filtered list per batch. Issues the key cannot read are simply left out, so one bad
 * reference never hides the others (a field that must exist would fail the whole answer).
 */
async function query(references: string[], options: LinearOptions, signal: AbortSignal | undefined, deadline: AbortSignal): Promise<Answer> {
  const filters = references.map((issue) => {
    const match = reference.exec(issue);
    return match ? { team: { key: { eqIgnoreCase: match[1] } }, number: { eq: Number(match[2]) } } : { id: { eq: issue.toLowerCase() } };
  });
  const text = "query($filter: IssueFilter, $first: Int) { issues(filter: $filter, first: $first, includeArchived: true) { nodes { id identifier updatedAt } } }";
  const body = await post({ query: text, variables: { filter: { or: filters }, first: LINEAR_BATCH_SIZE } }, options, signal, deadline) as GraphqlBody | null;
  const errors = Array.isArray(body?.errors) ? body.errors : [];
  if (errors.some((error) => error?.extensions?.type === "authentication error")) throw new LinearError("Linear refused the key.");
  const nodes = body?.data?.issues?.nodes;
  if (errors.length || !Array.isArray(nodes)) throw new LinearError("Linear reported an error.");
  const found = new Map<string, number>();
  for (const node of nodes) {
    const time = typeof node?.updatedAt === "string" ? Date.parse(node.updatedAt) : Number.NaN;
    if (Number.isNaN(time)) continue;
    if (typeof node.identifier === "string") found.set(node.identifier.toUpperCase(), time);
    if (typeof node.id === "string") found.set(node.id.toUpperCase(), time);
  }
  return { found };
}

const MAX_MOVED_LOOKUPS = 10;

/** Looks up an issue by identifier or id when the filtered list misses it. */
async function lookup(issue: string, options: LinearOptions, signal: AbortSignal | undefined, deadline: AbortSignal): Promise<number | undefined> {
  const body = await post({ query: "query($id: String!) { issue(id: $id) { updatedAt } }", variables: { id: issue } }, options, signal, deadline) as GraphqlBody | null;
  const errors = body?.errors ?? [];
  if (!Array.isArray(errors)) throw new LinearError("Linear reported an error.");
  if (errors.some((error) => error?.extensions?.type === "authentication error")) throw new LinearError("Linear refused the key.");
  if (errors.length > 0) {
    if (errors.every((error) => error?.extensions?.code === "ENTITY_NOT_FOUND"
      || (error?.extensions?.code === "INPUT_ERROR" && error.message === "Entity not found: Issue"))) return undefined;
    throw new LinearError("Linear reported an error.");
  }
  const result = body?.data?.issue;
  if (result === null) return undefined;
  const stamp = result?.updatedAt;
  const time = typeof stamp === "string" ? Date.parse(stamp) : Number.NaN;
  if (Number.isNaN(time)) throw new LinearError("Linear did not return an issue timestamp.");
  return time;
}

/**
 * Compares each Linear basis with the issue's current `updatedAt`. An item is stale when an issue
 * changed after its basis. With no key, or when Linear fails, the basis is "not re-checked", never stale.
 */
export async function checkLinearBases(
  request: ReviewRequest, options: LinearOptions, signal?: AbortSignal,
): Promise<ItemBasisCheck[]> {
  const items = request.items.filter(isDecisionItem).filter((item) => item.basis.some(({ kind }) => kind === "linear"));
  const linearBases = (item: ReviewDecisionItem) => item.basis.filter((basis): basis is LinearBasis => basis.kind === "linear");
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
      try {
        const deadline = deadlineOf(options);
        const { found } = await query(batch.map(([, issue]) => issue), options, signal, deadline);
        for (const [id] of batch) if (found.has(id)) updated.set(id, found.get(id)!);
        // A moved issue no longer matches its old team and number; try its old identifier directly.
        // Only issues the list missed are looked up, within the same time limit. A failed lookup affects only itself.
        const missing = batch.filter(([id]) => !found.has(id));
        await Promise.all(missing.map(async ([id, issue], index) => {
          if (index >= MAX_MOVED_LOOKUPS) return void unreadable.set(id, "Too many issues to look up one by one.");
          try {
            const time = await lookup(issue, options, signal, deadline);
            if (time !== undefined) updated.set(id, time);
            else unreadable.set(id, "Linear has no issue by this name for this key.");
          } catch (error) {
            unreadable.set(id, error instanceof Error ? error.message : "Linear could not be checked.");
          }
        }));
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
      // A recorded time without fractional seconds is compared at second precision: Linear answers in milliseconds.
      const whole = !/\.\d/.test(basis.updatedAt);
      return (whole ? Math.floor(current / 1000) * 1000 : current) > recorded
        ? { ...base, status: "stale", updatedAt: new Date(current).toISOString() }
        : { ...base, status: "current" };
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
    const body = await post({ query: "{ issues(first: 1, includeArchived: true) { nodes { identifier } } }" }, options, signal) as
      { data?: { issues?: { nodes?: unknown } }; errors?: unknown[] } | null;
    if (body?.errors?.length || !Array.isArray(body?.data?.issues?.nodes)) {
      return { ok: false, reason: "Linear did not return an issue list." };
    }
    return body.data.issues.nodes.length ? { ok: true } : { ok: false, reason: "The key can read no issue." };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : "Linear could not be reached." };
  }
}
