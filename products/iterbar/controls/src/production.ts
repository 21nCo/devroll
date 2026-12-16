// The production build of `@iterbar/controls`: the same exports as the package's entry, with no registry. A Vite build
// with `@iterbar/vite` resolves every import of the package here, and other bundlers reach it through the package's
// `production` export condition. Nothing registers, nothing runs and no page global is installed, so a bundler can
// drop each control's handler with the call that passes it. This module must never contain the registry's marker
// string: `iterbar check` fails a build whose output does.
import {
  DevControlError, type DevControlDefinition, type DevControlHandler, type DevControlInfo, type DevControlRun, type DevControlsApi,
  type DevControlsRegistryOptions, type DevControlsSnapshot,
} from "./definition.js";
import type { JsonValue } from "./json.js";

export {
  ACTION_LOG_LIMIT,
  DEFAULT_GROUP,
  DEV_CONTROL_KINDS,
  DevControlError,
  MAX_DEV_CONTROLS,
  MAX_SELECT_OPTIONS,
  validateDevControlDefinition,
  type ActionControlDefinition,
  type ActionHandler,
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
  type SelectControlDefinition,
  type SelectHandler,
  type ToggleControlDefinition,
  type ToggleHandler,
  type ValueControlDefinition,
  type ValueSource,
} from "./definition.js";
export { isJsonValue, type JsonValue } from "./json.js";

const unregistered = (): void => {};
const EMPTY_SNAPSHOT: DevControlsSnapshot = Object.freeze({ controls: Object.freeze([]), log: Object.freeze([]) });

function unknown(id: string): DevControlError {
  return new DevControlError("unknown_control", `No Iterbar dev control ${JSON.stringify(String(id))} is registered (dev controls are left out of production builds)`);
}

/** In production, a registry that keeps nothing: it lists no controls, and every run or state read is of an unknown control. */
export class DevControlsRegistry {
  readonly register: (definition: DevControlDefinition, handler: DevControlHandler) => () => void = () => unregistered;
  readonly list: () => DevControlInfo[] = () => [];
  readonly run: (id: string, input?: JsonValue) => Promise<DevControlRun> = (id) => Promise.reject(unknown(id));
  readonly state: (id: string) => JsonValue = (id) => {
    throw unknown(id);
  };

  readonly log: () => DevControlRun[] = () => [];
  readonly subscribe: (listener: (snapshot: DevControlsSnapshot) => void) => () => void = () => unregistered;
  readonly getSnapshot: () => DevControlsSnapshot = () => EMPTY_SNAPSHOT;
  readonly api: DevControlsApi = Object.freeze({
    list: this.list, run: this.run, state: this.state, log: this.log, subscribe: this.subscribe,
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
