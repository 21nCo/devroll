import type { AgentUsage } from "@devroll/harness";
import type { SessionInfo, Thread, UsageFigures } from "../protocol.js";
import type { UsageReporting } from "./describe.js";

export { USAGE_REPORTING, type UsageReporting } from "./describe.js";

export type UsageBaseline = NonNullable<Thread["usageBaseline"]>;

const count = (value: number | undefined): number => (typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0);
const amount = (value: number | undefined): number | null => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null);

export interface TurnUsage {
  /** What the turn alone used. */
  readonly figures: UsageFigures;
  /** What to measure the conversation's next turn against; null for a CLI that reports turns alone. */
  readonly baseline: UsageBaseline | null;
  /** What to measure the process's next cost against. */
  readonly processCostUsd: number | null;
}

/**
 * One turn's figures from what its CLI reported. `baseline` is what the conversation had reported before the turn
 * and `processCostUsd` what the process had; a report below either is a new conversation or process, counted whole.
 */
export function turnUsage(reporting: UsageReporting, usage: AgentUsage, baseline: UsageBaseline | null, processCostUsd: number | null): TurnUsage {
  const cached = usage.cachedInputTokens === undefined ? null : count(usage.cachedInputTokens);
  const reported: UsageBaseline = {
    inputTokens: count(usage.inputTokens) + (reporting.cachedInInput ? 0 : cached ?? 0),
    cachedInputTokens: cached,
    outputTokens: count(usage.outputTokens),
  };
  const continues = reporting.tokens === "conversation" && baseline !== null
    && reported.inputTokens >= baseline.inputTokens && reported.outputTokens >= baseline.outputTokens
    && (reported.cachedInputTokens ?? 0) >= (baseline.cachedInputTokens ?? 0);
  const tokens = continues ? {
    inputTokens: reported.inputTokens - baseline.inputTokens,
    cachedInputTokens: reported.cachedInputTokens === null ? null : reported.cachedInputTokens - (baseline.cachedInputTokens ?? 0),
    outputTokens: reported.outputTokens - baseline.outputTokens,
  } : reported;
  const cost = amount(usage.costUsd);
  const costUsd = cost === null || reporting.cost === "turn" || processCostUsd === null || cost < processCostUsd ? cost : cost - processCostUsd;
  return {
    figures: { ...tokens, costUsd },
    baseline: reporting.tokens === "conversation" ? reported : null,
    processCostUsd: reporting.cost === "process" ? cost ?? processCostUsd : null,
  };
}

/** How full the agent's context is after a turn, as far as its CLI said. */
export interface ContextSize {
  readonly contextTokens: number | null;
  readonly contextWindow: number | null;
}

const size = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : null);

/**
 * The conversation's size and the model's window from a turn's usage. Both fields are optional additions of
 * `@devroll/harness`, read by name so that a version without them reads as "not said".
 */
export function contextSize(usage: AgentUsage): ContextSize {
  const { contextTokens, contextWindow } = usage as { readonly contextTokens?: unknown; readonly contextWindow?: unknown };
  return { contextTokens: size(contextTokens), contextWindow: size(contextWindow) };
}

/**
 * The session record with a new context size. A field is written only once its CLI has reported one, so the record
 * of an agent that never does stays as it was.
 */
export function withContext(session: SessionInfo, context: ContextSize): SessionInfo {
  const changed = (["contextTokens", "contextWindow"] as const).filter((field) => (session[field] ?? null) !== context[field]);
  if (changed.length === 0) return session;
  return { ...session, ...Object.fromEntries(changed.map((field) => [field, context[field]])) };
}

const sum = (left: number | null, right: number | null): number | null => (left === null && right === null ? null : (left ?? 0) + (right ?? 0));

/**
 * The thread's session record after a turn that used `figures`, or that reported nothing (`null`). `context` is how
 * full the agent's context was when the turn ended; a turn that does not say leaves no stale size behind.
 */
export function addTurnUsage(session: SessionInfo | null | undefined, figures: UsageFigures | null, at: string, context: ContextSize | null = null): SessionInfo | null {
  if (!session && !figures) return null;
  const before: SessionInfo = session ?? { model: null, turns: 0, lastTurn: null, total: { inputTokens: 0, cachedInputTokens: null, outputTokens: 0, costUsd: null }, updatedAt: at };
  if (!figures) return before.lastTurn === null ? before : { ...before, lastTurn: null, updatedAt: at };
  return withContext({
    model: before.model,
    turns: before.turns + 1,
    lastTurn: figures,
    total: {
      inputTokens: before.total.inputTokens + figures.inputTokens,
      cachedInputTokens: sum(before.total.cachedInputTokens, figures.cachedInputTokens),
      outputTokens: before.total.outputTokens + figures.outputTokens,
      costUsd: sum(before.total.costUsd, figures.costUsd),
    },
    ...(before.contextTokens === undefined ? {} : { contextTokens: before.contextTokens }),
    ...(before.contextWindow === undefined ? {} : { contextWindow: before.contextWindow }),
    updatedAt: at,
  }, context ?? { contextTokens: null, contextWindow: null });
}

/** The session record with the model its CLI named. */
export function withModel(session: SessionInfo | null | undefined, named: string | null, at: string): SessionInfo | null {
  const model = named === null ? null : named.slice(0, 200);
  if (!session && model === null) return null;
  if (session && session.model === model) return session;
  return { ...(session ?? { turns: 0, lastTurn: null, total: { inputTokens: 0, cachedInputTokens: null, outputTokens: 0, costUsd: null } }), model, updatedAt: at };
}

/**
 * Fallback, text-based: true for a notice that says the agent's CLI compacted its context. `@devroll/harness` reports a
 * compaction with a `context.compacted` event, which is what the service acts on; this only catches an adapter
 * that says it in a notice instead ("Context compacted", for one that is finished, not one that is starting).
 */
export function isCompactionNotice(notice: { readonly level: "info" | "warning"; readonly text: string }): boolean {
  return notice.level === "info" && /\bcompacted\b/i.test(notice.text);
}

/** A `context.compacted` event of `@devroll/harness`, read by name so that a version without the event still compiles. */
export function compactedEvent(event: { readonly type: string }): { readonly postTokens: number | null } | null {
  if (event.type !== "context.compacted") return null;
  return { postTokens: size((event as { readonly postTokens?: unknown }).postTokens) };
}

const EDIT_TOOLS = /^(?:edit|multiedit|write|notebookedit)$/i;
const FILE_CHANGE_KIND = /^(?:add|update|delete|change|modify|create|remove|rename)\s+/i;

/** The files a tool call says it changes: Claude Code's edit tools name one path, Codex's `file_change` lists several. */
export function editedPaths(tool: { readonly name: string; readonly summary: string }): string[] {
  const line = tool.summary.split("\n")[0]?.trim() ?? "";
  const named = EDIT_TOOLS.test(tool.name) ? [line] : tool.name === "file_change" ? line.split(", ").map((part) => part.replace(FILE_CHANGE_KIND, "")) : [];
  return named.filter((path) => path !== "" && !path.endsWith("…"));
}

/** The files a turn's finished tool calls say they changed. */
export function changedPaths(tools: ReadonlyArray<{ readonly name: string; readonly summary: string; readonly ok: boolean | null }>): string[] {
  return [...new Set(tools.filter(({ ok }) => ok === true).flatMap(editedPaths))];
}
