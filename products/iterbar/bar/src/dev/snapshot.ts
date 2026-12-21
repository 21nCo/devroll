import {
  DEV_STATE_ACTION_LIMIT, DEV_STATE_CONTROL_LIMIT, devStateActionSchema, devStateClockSchema, devStateControlSchema,
  devStateSchema, type DevState, type DevStateAction, type DevStateClock, type DevStateControl,
} from "@iterbar/core";
import type { DevControlRunView, DevControlsPageApi, DevControlView } from "./dev-sheet.js";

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

/**
 * The input that replays `run`: a time run given a time (which may name a time of day) replays the absolute time it
 * passed the clock, in the input's own shape, so replay makes the same clock call (a bare time stays a `setTime`) and a
 * clock override sees the same argument. A reset, freeze or unfreeze alone replays its own input, so replay calls
 * `reset` or `update({ frozen })` as the source run did, while the clock setting it applied stays on the run log
 * (`appliedTime`). Any other run, and a run from an older registry, replays its input.
 */
function replayInput(run: DevControlRunView): unknown {
  const { input, resolvedTime } = run;
  if (typeof resolvedTime === "number" && Number.isFinite(resolvedTime)) {
    if (typeof input === "string" || typeof input === "number") return resolvedTime;
    if (typeof input === "object" && input !== null && !Array.isArray(input)) return { ...input, time: resolvedTime };
  }
  return input;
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
      const timed = run.appliedTime !== undefined || run.resolvedTime !== undefined;
      return kind === undefined ? run.ok || timed : run.ok && !timed;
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
    const actions = started.slice(-DEV_STATE_ACTION_LIMIT).flatMap(({ run }): DevStateAction[] => {
      const input = jsonValue(replayInput(run));
      const parsed = devStateActionSchema.safeParse({
        id: run.id,
        ...(input === undefined ? {} : { input }),
        at: run.time,
        by: options.ranByAgent?.(run.seq) ? "agent" : "owner",
      });
      return parsed.success ? [parsed.data] : [];
    });
    const now = clock(views);
    const result = devStateSchema.safeParse({ controls, actions, ...(now ? { clock: now } : {}) });
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}
