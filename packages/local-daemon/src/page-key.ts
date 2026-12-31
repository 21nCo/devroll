/** The page's side of a daemon that only its user may open (`createPageAccess`). Runs in the browser. */

/** Where a page trades the code it was opened with for the daemon's key: `POST`, the code as the Bearer credential. */
export const OPEN_PATH = "/open";
/** Where the daemon proves that it holds the key: `GET`, with a value of the page's choice as the last segment. */
export const PROOF_PATH = "/proof";
/** What the fragment of an address that opens the page holds before its code. */
export const OPEN_FRAGMENT = "#open=";
export const STORAGE_KEY = "devroll:page-key";

/**
 * Whether the daemon this key belongs to answers on this address. Any program can listen there once the daemon has
 * stopped, so a page asks before it sends anything again; the question does not hold the key.
 */
export async function daemonHoldsKey(key: string): Promise<boolean> {
  const text = new TextEncoder();
  const value = crypto.randomUUID();
  try {
    const response = await fetch(`${PROOF_PATH}/${value}`, { credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(10_000) });
    const { proof } = (await response.json()) as { proof: string };
    const hmac = await crypto.subtle.importKey("raw", text.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    return await crypto.subtle.verify("HMAC", hmac, Uint8Array.from(atob(proof), (char) => char.charCodeAt(0)), text.encode(value));
  } catch {
    return false;
  }
}

/** This tab's storage, or that of all tabs, which belongs to this port alone; nothing when the browser blocks it. */
function stored(allTabs: boolean, change?: (storage: Storage) => void): string | null {
  try {
    const storage = allTabs ? localStorage : sessionStorage;
    change?.(storage);
    return storage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

/**
 * The key this tab may use, or `null` when it has none and the page can only say how to open it. The code leaves the
 * address bar and the history entry before anything else happens; what a browser wrote down until then is a code that
 * no longer works. The key stays in this tab's session storage, so a reload keeps it. It is not a cookie, which a
 * browser would send to every port of the host. With `allTabs` every tab of this port shares it, for a page whose links
 * open new tabs; that is safe only for a daemon with a new port at each start.
 */
export async function takePageKey({ allTabs = false } = {}): Promise<string | null> {
  const { hash, pathname, search } = location;
  if (hash.startsWith(OPEN_FRAGMENT)) {
    history.replaceState(null, "", `${pathname}${search}`);
    const headers = { authorization: `Bearer ${hash.slice(OPEN_FRAGMENT.length)}` };
    const response = await fetch(OPEN_PATH, { method: "POST", credentials: "omit", headers }).catch(() => null);
    if (response?.ok) {
      const { key } = (await response.json()) as { key: string };
      stored(allTabs, (storage) => storage.setItem(STORAGE_KEY, key));
      return key;
    }
  }
  const key = stored(allTabs);
  if (key === null || (await daemonHoldsKey(key))) return key;
  stored(allTabs, (storage) => storage.removeItem(STORAGE_KEY));
  return null;
}
