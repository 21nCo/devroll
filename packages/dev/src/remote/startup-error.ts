import { DevFnError } from "../core/types.js";

const reasons = {
  install: "The frozen dependency install failed.",
  service: "The remote app failed to start.",
};

export class RemoteStartupError extends DevFnError {
  constructor(step: keyof typeof reasons) {
    super("DEVFN_REMOTE_UNAVAILABLE", reasons[step]);
  }
}

export function remoteSyncFailureState(error: unknown, published: boolean) {
  return !published && error instanceof RemoteStartupError ? "failed" : "degraded";
}
