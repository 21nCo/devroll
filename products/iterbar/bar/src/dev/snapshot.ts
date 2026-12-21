import {
  DEV_STATE_ACTION_LIMIT, DEV_STATE_CONTROL_LIMIT, devStateActionSchema, devStateClockSchema, devStateControlSchema,
  devStateSchema, type DevState, type DevStateAction, type DevStateClock, type DevStateControl,
} from "@iterbar/core";
import type { DevControlsPageApi, DevControlView } from "./dev-sheet.js";

/**
 * Largest serialized control state or action input a snapshot carries. A larger one is replaced by the marker agent
 * runs use, `{ "iterbar.truncated": true, bytes }`, so a page with many large values cannot make the comment too big
 * for the daemon to take.
 */
export const MAX_DEV_STATE_VALUE_BYTES = 2 * 1024;

const utf8 = new TextEncoder();

/** `value` as JSON data the snapshot can carry, or the truncation marker; `undefined` for a value that is not JSON. */
function jsonValue(value: unknown): unknown {
  let text: string | undefined;
  try {
    text = JSON.stringify(value);
  } catch {
    return undefined;
  }
  if (text === undefined) return undefined;
  const bytes = utf8.encode(text).length;
  return bytes <= MAX_DEV_STATE_VALUE_BYTES ? JSON.parse(text) as unknown : { "iterbar.truncated": true, bytes };
}

/** The control as the snapshot carries it; `null` for one it cannot, such as a kind from a newer controls package. */
function control(view: DevControlView): DevStateControl | null {
  const state = jsonValue(view.state === undefined ? null : view.state);
  const parsed = devStateControlSchema.safeParse({ id: view.id, kind: view.kind, state: state === undefined ? null : state });
  return parsed.success ? parsed.data : null;
}

/** The dev clock as the page's time control shows it: `{ time, offset, frozen }`. */
function clock(controls: readonly DevControlView[]): DevStateClock | undefined {
  for (const view of controls) {
    if (view.kind !== "time" || typeof view.state !== "object" || view.state === null) continue;
    const { time, offset, frozen } = view.state as Record<string, unknown>;
    const parsed = devStateClockSchema.safeParse({ now: time, offset, frozen });
    if (parsed.success) return parsed.data;
  }
  return undefined;
}

export interface DevStateOptions {
  /** Whether the run with this action log `seq` was asked for by an agent through the daemon. */
  readonly ranByAgent?: (seq: number) => boolean;
}

/**
 * The page's dev state for a comment: every control's id, kind and state, the last {@link DEV_STATE_ACTION_LIMIT}
 * successful runs and time runs (in the order they started, each marked as the owner's or an agent's) and the dev clock when the page has a time
 * control. `undefined` when the page has no controls, or when its controls cannot be read: the comment then goes
 * without it rather than failing. Never holds handler code or page data, only states and run inputs.
 */
export function captureDevState(api: DevControlsPageApi | null, options: DevStateOptions = {}): DevState | undefined {
  if (!api) return undefined;
  try {
    const views = api.list();
    if (views.length === 0) return undefined;
    const controls = views.slice(0, DEV_STATE_CONTROL_LIMIT).map(control).filter((each): each is DevStateControl => each !== null);
    // A failed run changed nothing and would fail again on replay, so it is left out, except a time run: the registry
    // moves the clock before it calls the handler, so the clock stays moved when the handler throws.
    const kinds = new Map(views.map((view) => [view.id, view.kind]));
    const kept = api.log().filter((run) => {
      const kind = kinds.get(run.id);
      if (kind === "time") return true;
      // A clock move stays in the history when its control has unregistered since (the actions after it read the moved
      // clock), but not when another kind of control has registered under its id: that run is not a time move now.
      return kind === undefined ? run.ok || run.appliedTime !== undefined : run.ok && run.appliedTime === undefined;
    });
    // Replay follows start order. Older registries only expose timestamps, so fall back to a stable timestamp sort.
    // The snapshot requires a start timestamp even when a sequence is available.
    const started = kept.map((run) => ({ run, at: typeof run.time === "string" ? Date.parse(run.time) : Number.NaN }))
      .filter(({ at }) => !Number.isNaN(at));
    if (started.every(({ run }) => Number.isSafeInteger(run.startSeq))) {
      started.sort((left, right) => left.run.startSeq! - right.run.startSeq!);
    } else {
      started.sort((left, right) => left.at - right.at);
    }
    let replayedFrozen = false;
    const actions = started.slice(-DEV_STATE_ACTION_LIMIT).flatMap(({ run }): DevStateAction[] => {
      const isTime = kinds.get(run.id) === "time" || run.appliedTime !== undefined;
      const applied = run.appliedTime;
      const hasAppliedTime = typeof applied?.time === "number" && Number.isFinite(applied.time);
      const bareTime = typeof run.input === "string" || typeof run.input === "number";
      // A move to a time replays as the absolute setting it applied, not as an input that may name a time of day.
      // Keep a bare time input bare (epoch ms) when replay is already in the same freeze state, so it still
      // dispatches through clock.setTime instead of clock.update.
      const rawInput = !hasAppliedTime
        ? run.input
        : bareTime && (applied.frozen === undefined || applied.frozen === replayedFrozen)
          ? applied.time
          : applied;
      const input = jsonValue(rawInput);
      const parsed = devStateActionSchema.safeParse({
        id: run.id,
        ...(input === undefined ? {} : { input }),
        at: run.time,
        by: options.ranByAgent?.(run.seq) ? "agent" : "owner",
      });
      if (!parsed.success) return [];
      if (isTime) {
        if (typeof applied?.frozen === "boolean") {
          replayedFrozen = applied.frozen;
        } else if (run.input === undefined) {
          replayedFrozen = false;
        } else if (typeof run.input === "object" && run.input !== null && !Array.isArray(run.input)) {
          const frozen = (run.input as { frozen?: unknown }).frozen;
          if (typeof frozen === "boolean") replayedFrozen = frozen;
        }
      }
      return [parsed.data];
    });
    const now = clock(views);
    const result = devStateSchema.safeParse({ controls, actions, ...(now ? { clock: now } : {}) });
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}
