import { useSyncExternalStore } from "react";

/** The example's signed-in plan and network state: the app reads them, and its dev controls change them. */
export interface Session {
  readonly plan: "starter" | "team";
  readonly offline: boolean;
}

let session: Session = { plan: "starter", offline: false };
const listeners = new Set<() => void>();

export function getSession(): Session {
  return session;
}

export function updateSession(change: Partial<Session>): void {
  session = { ...session, ...change };
  for (const listener of listeners) listener();
}

export function subscribeSession(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** A line under the page that shows the session. */
export function SessionStatus() {
  const { plan, offline } = useSyncExternalStore(subscribeSession, getSession);
  return (
    <p id="session">
      Plan: <strong id="session-plan">{plan === "team" ? "Team" : "Starter"}</strong>
      {offline ? <span id="session-offline"> · Offline</span> : null}
    </p>
  );
}
