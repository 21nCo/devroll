/** Notices that the daemon now serves a newer canvas app than the one this tab runs, and brings the tab up to date. */

const TAG = /<(?:script|link)\b[^>]*>/gi;
const REFERENCE = /\b(?:src|href)\s*=\s*["']([^"']+)["']/i;

/**
 * What identifies a build in its index.html: the hashed entry script and stylesheets, in order. Null when the page
 * has none (the dev server's page, whose files are not hashed).
 */
export function buildIdOf(html: string): string | null {
  const files = (html.match(TAG) ?? [])
    .filter((tag) => /^<script/i.test(tag) ? /\btype\s*=\s*["']?module/i.test(tag) : /\brel\s*=\s*["']?stylesheet/i.test(tag))
    .map((tag) => REFERENCE.exec(tag)?.[1])
    .filter((file): file is string => typeof file === "string" && /-[\w-]{6,}\.(?:js|css)$/.test(file));
  return files.length > 0 ? files.join(" ") : null;
}

export type UpdateStep = "none" | "reload" | "offer";

/**
 * What to do about the build the daemon serves now. A newer build reloads the tab, unless the owner is typing or the
 * tab already reloaded for that build (a reload that did not help must not repeat): then the tab offers the reload.
 */
export function updateStep(input: { loaded: string | null; served: string | null; typing: boolean; reloadedFor: string | null }): UpdateStep {
  const { loaded, served, typing, reloadedFor } = input;
  if (loaded === null || served === null || loaded === served) return "none";
  return typing || reloadedFor === served ? "offer" : "reload";
}

export interface UpdateCheck {
  /** Reads the served build and acts on it, without a reload when something is `unsent` by then; resolves to true when the tab should offer a reload. */
  check(unsent: () => boolean): Promise<boolean>;
  reload(): void;
}

const RELOADED_KEY = "designplane:reloaded-for";

/** True while a reload would lose something: unsent chat text, or a field that holds the keyboard. */
function ownerIsTyping(): boolean {
  const chat = document.querySelector<HTMLElement & { hasUnsentText?: boolean }>("devroll-chat");
  let active = document.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  return chat?.hasUnsentText === true || active?.matches("input, textarea, select") === true;
}

/** The check for a real tab. `loaded` is the build id of the page as it first arrived. */
export function browserUpdateCheck(loaded: string | null = buildIdOf(document.documentElement.outerHTML)): UpdateCheck {
  const reload = (): void => location.reload();
  const session = (): Storage | null => {
    try {
      return globalThis.sessionStorage ?? null;
    } catch {
      return null;
    }
  };
  return {
    reload,
    async check(unsent) {
      if (loaded === null) return false;
      let served: string | null = null;
      try {
        const response = await fetch("/", { cache: "no-store", headers: { Accept: "text/html" } });
        if (response.ok) served = buildIdOf(await response.text());
      } catch { /* The daemon is away; the next reconnect checks again. */ }
      const step = updateStep({ loaded, served, typing: unsent() || ownerIsTyping(), reloadedFor: session()?.getItem(RELOADED_KEY) ?? null });
      if (step === "reload" && served !== null) {
        try {
          session()?.setItem(RELOADED_KEY, served);
        } catch { /* Without storage the reload is offered next time instead of repeated. */ }
        reload();
      }
      return step === "offer";
    },
  };
}
