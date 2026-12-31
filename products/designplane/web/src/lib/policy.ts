/**
 * The canvas page's content security policy names the dev server it may frame, and a page keeps the policy it was
 * loaded with. A canvas opened before its dev server registered (a project that was just started) can therefore
 * never show a tile. When the browser reports that framing the dev server was blocked, the page is loaded again and
 * gets a policy that names it.
 */
const RELOADED_AT_KEY = "designplane:policy-reload";
/** One reload per this long, so a policy that still blocks after a reload does not reload forever. */
const RELOAD_GAP_MS = 15_000;

export interface FramePolicyDeps {
  target: Pick<Document, "addEventListener" | "removeEventListener">;
  storage: Pick<Storage, "getItem" | "setItem">;
  reload: () => void;
  /** Whether a reload would lose something; the reload is offered then. */
  hasUnsent: () => boolean;
  offer: () => void;
  now: () => number;
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/** Reloads the page when framing the project's dev server is blocked by the page's policy. Returns how to stop. */
export function reloadWhenFramingIsBlocked(devServerOrigin: () => string | null, deps: Partial<FramePolicyDeps> = {}): () => void {
  const target = deps.target ?? document;
  const storage = deps.storage ?? sessionStorage;
  const reload = deps.reload ?? (() => location.reload());
  const now = deps.now ?? Date.now;

  const blocked = (event: Event) => {
    const { effectiveDirective, blockedURI } = event as SecurityPolicyViolationEvent;
    const origin = devServerOrigin();
    if (effectiveDirective !== "frame-src" || origin === null || originOf(blockedURI) !== origin) return;
    if (deps.hasUnsent?.()) {
      deps.offer?.();
      return;
    }
    const last = Number(storage.getItem(RELOADED_AT_KEY) ?? 0);
    if (now() - last < RELOAD_GAP_MS) return;
    storage.setItem(RELOADED_AT_KEY, String(now()));
    reload();
  };
  target.addEventListener("securitypolicyviolation", blocked);
  return () => target.removeEventListener("securitypolicyviolation", blocked);
}
