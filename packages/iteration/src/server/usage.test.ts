import { describe, expect, it } from "vitest";
import { addTurnUsage, changedPaths, compactedEvent, contextSize, isCompactionNotice, turnUsage, USAGE_REPORTING, withContext, withModel } from "./usage.js";

const AT = "2026-03-01T10:00:00.000Z";
const LATER = "2026-03-01T10:05:00.000Z";

describe("turnUsage", () => {
  it("counts Claude Code's cached tokens into the input, and takes the turn's cost out of the process's running cost", () => {
    const claude = USAGE_REPORTING["claude-code"];
    const first = turnUsage(claude, { inputTokens: 4, outputTokens: 181, cachedInputTokens: 36_182, costUsd: 0.002 }, null, null);
    expect(first).toEqual({ figures: { inputTokens: 36_186, cachedInputTokens: 36_182, outputTokens: 181, costUsd: 0.002 }, baseline: null, processCostUsd: 0.002 });
    const second = turnUsage(claude, { inputTokens: 2, outputTokens: 3, cachedInputTokens: 22_438, costUsd: 0.0025 }, null, first.processCostUsd);
    expect(second.figures).toMatchObject({ inputTokens: 22_440, outputTokens: 3 });
    expect(second.figures.costUsd).toBeCloseTo(0.0005, 10);
    expect(second.processCostUsd).toBe(0.0025);
    // A new process counts its cost from zero again.
    expect(turnUsage(claude, { inputTokens: 1, outputTokens: 1, costUsd: 0.001 }, null, 0.0025).figures.costUsd).toBe(0.001);
  });

  it("takes a Codex turn out of the conversation's running totals", () => {
    const codex = USAGE_REPORTING.codex;
    const first = turnUsage(codex, { inputTokens: 90_269, outputTokens: 242, cachedInputTokens: 70_510 }, null, null);
    expect(first.figures).toEqual({ inputTokens: 90_269, cachedInputTokens: 70_510, outputTokens: 242, costUsd: null });
    expect(first.baseline).toEqual({ inputTokens: 90_269, cachedInputTokens: 70_510, outputTokens: 242 });
    const second = turnUsage(codex, { inputTokens: 185_082, outputTokens: 680, cachedInputTokens: 164_415 }, first.baseline, null);
    expect(second.figures).toEqual({ inputTokens: 94_813, cachedInputTokens: 93_905, outputTokens: 438, costUsd: null });
    // Totals below the last ones are a new conversation, counted whole.
    const fresh = turnUsage(codex, { inputTokens: 500, outputTokens: 20 }, second.baseline, null);
    expect(fresh.figures).toEqual({ inputTokens: 500, cachedInputTokens: null, outputTokens: 20, costUsd: null });
  });

  it("reads figures that are not counts as nothing", () => {
    const { figures } = turnUsage(USAGE_REPORTING["claude-code"], { inputTokens: Number.NaN, outputTokens: -5, costUsd: Number.POSITIVE_INFINITY }, null, null);
    expect(figures).toEqual({ inputTokens: 0, cachedInputTokens: null, outputTokens: 0, costUsd: null });
  });
});

describe("addTurnUsage and withModel", () => {
  it("adds turns up, and forgets the last turn's figures after a turn that reported none", () => {
    expect(addTurnUsage(null, null, AT)).toBeNull();
    const one = addTurnUsage(null, { inputTokens: 100, cachedInputTokens: 40, outputTokens: 10, costUsd: 0.01 }, AT);
    const two = addTurnUsage(one, { inputTokens: 50, cachedInputTokens: null, outputTokens: 5, costUsd: null }, LATER);
    expect(two).toEqual({
      model: null, turns: 2, lastTurn: { inputTokens: 50, cachedInputTokens: null, outputTokens: 5, costUsd: null },
      total: { inputTokens: 150, cachedInputTokens: 40, outputTokens: 15, costUsd: 0.01 }, updatedAt: LATER,
    });
    expect(addTurnUsage(two, null, LATER)).toMatchObject({ turns: 2, lastTurn: null, total: { inputTokens: 150 } });
  });

  it("records the model a session names, and nothing for a session that names none before any turn", () => {
    expect(withModel(null, null, AT)).toBeNull();
    const named = withModel(undefined, "fake-model-1", AT);
    expect(named).toMatchObject({ model: "fake-model-1", turns: 0, lastTurn: null });
    expect(withModel(named, "fake-model-1", LATER)).toBe(named);
    expect(withModel(named, null, LATER)).toMatchObject({ model: null, updatedAt: LATER });
  });
});

describe("the size of the conversation", () => {
  const figures = { inputTokens: 100, cachedInputTokens: 40, outputTokens: 10, costUsd: null };

  it("is read from a turn's usage when its CLI gives it, and is nothing otherwise", () => {
    expect(contextSize({ inputTokens: 4, outputTokens: 2 })).toEqual({ contextTokens: null, contextWindow: null });
    const sized = { inputTokens: 4, outputTokens: 2, contextTokens: 38_210, contextWindow: 200_000 };
    expect(contextSize(sized)).toEqual({ contextTokens: 38_210, contextWindow: 200_000 });
    const odd = { inputTokens: 4, outputTokens: 2, contextTokens: -1, contextWindow: "large" };
    expect(contextSize(odd as unknown as Parameters<typeof contextSize>[0])).toEqual({ contextTokens: null, contextWindow: null });
  });

  it("is stored with the turn, and left out of the record of an agent that never reports one", () => {
    const plain = addTurnUsage(null, figures, AT);
    expect(plain).not.toHaveProperty("contextTokens");
    expect(plain).not.toHaveProperty("contextWindow");
    const sized = addTurnUsage(plain, figures, LATER, { contextTokens: 38_210, contextWindow: 200_000 });
    expect(sized).toMatchObject({ turns: 2, contextTokens: 38_210, contextWindow: 200_000 });
    // A turn that does not say how large the conversation is leaves no stale size behind.
    expect(addTurnUsage(sized, figures, LATER)).toMatchObject({ turns: 3, contextTokens: null, contextWindow: null });
    expect(addTurnUsage(sized, figures, LATER, { contextTokens: 41_000, contextWindow: null })).toMatchObject({ contextTokens: 41_000, contextWindow: null });
  });

  it("changes without a turn, as after a compaction", () => {
    const sized = addTurnUsage(null, figures, AT, { contextTokens: 150_000, contextWindow: 200_000 });
    if (!sized) throw new Error("expected a session record");
    expect(withContext(sized, { contextTokens: 150_000, contextWindow: 200_000 })).toBe(sized);
    expect(withContext(sized, { contextTokens: 9_000, contextWindow: 200_000 })).toEqual({ ...sized, contextTokens: 9_000 });
  });
});

describe("compactedEvent", () => {
  it("reads the event a CLI's adapter sends when the context was compacted", () => {
    expect(compactedEvent({ type: "context.compacted", turnId: null, trigger: "auto", preTokens: 152_000, postTokens: 9_000 } as { type: string })).toEqual({ postTokens: 9_000 });
    expect(compactedEvent({ type: "context.compacted" })).toEqual({ postTokens: null });
    expect(compactedEvent({ type: "notice" })).toBeNull();
  });
});

describe("isCompactionNotice", () => {
  it("is true only for a notice that says the context was compacted", () => {
    expect(isCompactionNotice({ level: "info", text: "Context compacted" })).toBe(true);
    expect(isCompactionNotice({ level: "info", text: "Conversation compacted (auto, 152000 tokens before)" })).toBe(true);
    expect(isCompactionNotice({ level: "info", text: "Compacting" })).toBe(false);
    expect(isCompactionNotice({ level: "warning", text: "Context compacted" })).toBe(false);
    expect(isCompactionNotice({ level: "info", text: "Rate limit status: allowed_warning" })).toBe(false);
  });
});

describe("changedPaths", () => {
  it("names the files that finished edit tools and Codex file changes say they changed", () => {
    expect(changedPaths([
      { name: "Edit", summary: "src/Button.svelte", ok: true },
      { name: "Write", summary: "src/new file.ts", ok: true },
      { name: "Edit", summary: "src/failed.ts", ok: false },
      { name: "Edit", summary: "src/running.ts", ok: null },
      { name: "Read", summary: "src/read.ts", ok: true },
      { name: "file_change", summary: "update src/a.ts, add src/b.ts", ok: true },
      { name: "Edit", summary: "src/Button.svelte", ok: true },
    ])).toEqual(["src/Button.svelte", "src/new file.ts", "src/a.ts", "src/b.ts"]);
  });
});
