// The production build of `@iterbar/controls`: the same exports as the package's entry, with no registry. A Vite build
// with `@iterbar/vite` resolves every import of the package here, and other bundlers reach it through the package's
// `production` export condition. Nothing registers, nothing runs and no page global is installed, so a bundler can
// drop each control's handler with the call that passes it. This module must never contain the registry's marker
// string: `iterbar check` fails a build whose output does.
import {
  DevControlError, type DevControlInfo, type DevControlRun, type DevControlsApi,
  type DevControlsRegistryOptions, type DevControlsSnapshot,
} from "./definition.js";
import type { JsonValue } from "./json.js";
import type { DevControlPreset, DevControlPresetRun } from "./presets.js";

export {
  ACTION_LOG_LIMIT,
  DEFAULT_GROUP,
  DEV_CONTROL_KINDS,
  DevControlError,
  MAX_DEV_CONTROLS,
  MAX_SELECT_OPTIONS,
  MAX_TIME_PRESETS,
  MAX_UNIT_LENGTH,
  validateDevControlDefinition,
  type ActionControlDefinition,
  type ActionHandler,
  type DateControlDefinition,
  type DateControlOptions,
  type DateHandler,
  type DevControlBounds,
  type DevControlDefinition,
  type DevControlErrorCode,
  type DevControlHandler,
  type DevControlInfo,
  type DevControlKind,
  type DevControlOption,
  type DevControlRun,
  type DevControlsApi,
  type DevControlsRegistryOptions,
  type DevControlsSnapshot,
  type NumberControlDefinition,
  type NumberControlOptions,
  type NumberHandler,
  type SelectControlDefinition,
  type SelectHandler,
  type TimeControlDefinition,
  type TimeControlState,
  type TimeHandler,
  type TimePreset,
  type ToggleControlDefinition,
  type ToggleHandler,
  type ValueControlDefinition,
  type ValueSource,
} from "./definition.js";
export {
  DevClock,
  getDevClock,
  now,
  resolveDevClockTime,
  type DevClockOptions,
  type DevClockState,
  type DevClockTime,
} from "./clock.js";
export { isJsonValue, type JsonValue } from "./json.js";
export {
  DEV_CONTROLS_CONFIG_KEY,
  getDevControlsConfig,
  normalizeDevControlsConfig,
  type DevControlPreset,
  type DevControlPresetRun,
  type DevControlPresetStep,
  type DevControlPresetStop,
  type DevControlsConfig,
} from "./presets.js";

const unregistered = (): void => {};
const EMPTY_SNAPSHOT: DevControlsSnapshot = Object.freeze({ controls: Object.freeze([]), log: Object.freeze([]) });

function unknown(id: string): DevControlError {
  return new DevControlError("unknown_control", `No Iterbar dev control ${JSON.stringify(String(id))} is registered (dev controls are left out of production builds)`);
}

/** In production, a registry that keeps nothing: it lists no controls, and every run or state access is of an unknown control. */
export class DevControlsRegistry {
  readonly register: import("./registry.js").DevControlsRegistry["register"] = () => unregistered;
  readonly list: () => DevControlInfo[] = () => [];
  readonly run: (id: string, input?: JsonValue) => Promise<DevControlRun> = (id) => Promise.reject(unknown(id));
  readonly state: (id: string) => JsonValue = (id) => {
    throw unknown(id);
  };
  readonly setState: import("./registry.js").DevControlsRegistry["setState"] = (id) => {
    throw unknown(id);
  };

  readonly log: () => DevControlRun[] = () => [];
  readonly subscribe: (listener: (snapshot: DevControlsSnapshot) => void) => () => void = () => unregistered;
  readonly getSnapshot: () => DevControlsSnapshot = () => EMPTY_SNAPSHOT;
  readonly presets: () => DevControlPreset[] = () => [];
  readonly runPreset: (id: string) => Promise<DevControlPresetRun<DevControlRun>> = (id) => Promise.reject(
    new DevControlError("unknown_preset", `No Iterbar dev controls preset ${JSON.stringify(String(id))} is configured (dev controls are left out of production builds)`),
  );

  readonly groups: () => string[] = () => [];
  readonly api: DevControlsApi = Object.freeze({
    list: this.list, run: this.run, state: this.state, log: this.log, subscribe: this.subscribe,
    presets: this.presets, runPreset: this.runPreset, groups: this.groups, shortcut: () => null,
  });
}

let shared: DevControlsRegistry | undefined;

/** In production, a registry that keeps nothing (its options are ignored: there are no runs to time); it is installed nowhere. */
export const createDevControlsRegistry: (options?: DevControlsRegistryOptions) => DevControlsRegistry = () => new DevControlsRegistry();

/** In production, installs nothing on the page API and returns false. */
export const installControlsApi: (registry: DevControlsRegistry, pageApi: object) => boolean = () => false;

/** In production, one registry that keeps nothing, with no page global. */
export function getDevControlsRegistry(): DevControlsRegistry {
  return (shared ??= new DevControlsRegistry());
}

/**
 * In production, registers nothing: the handler is neither kept nor called, and the returned unregister function does
 * nothing. The calls a page makes to it can be dropped from the bundle.
 */
export const registerDevControl: typeof import("./registry.js").registerDevControl = /* @__NO_SIDE_EFFECTS__ */ () => unregistered;

/**
 * In production, sets nothing: no config is kept and no page global is installed, so a page's presets are left out of
 * the bundle with the call that passes them.
 */
export const setDevControlsConfig: typeof import("./presets.js").setDevControlsConfig = /* @__NO_SIDE_EFFECTS__ */ () => {};
