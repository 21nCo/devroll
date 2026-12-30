/**
 * The page's way to the daemon. Nothing leaves the page unless the daemon that holds the page's key answers: once it
 * has stopped, any program can listen on its address, and it comes back on another one. Until `connect`, requests go
 * out as they are and the daemon refuses them.
 */
interface Connection {
  key: string;
  /** Whether the daemon of the key answers, asked without giving the key away. */
  proves: () => Promise<boolean>;
  onlost: (lost: boolean) => void;
}

let connection: Connection | undefined;
let pass = "";
let gone = false;
/** Requests made together share one question. */
let proof: Promise<boolean> | undefined;

export function connect(to: Connection): void {
  connection = to;
}

export async function daemonFetch(input: string, init: RequestInit = {}): Promise<Response> {
  if (!connection) return fetch(input, init);
  const { key, proves, onlost } = connection;
  proof ??= proves().finally(() => (proof = undefined));
  const holds = await proof;
  gone = !holds;
  onlost(gone);
  if (!holds) throw new TypeError("Diffpanel has stopped or started again");
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${key}`);
  return fetch(input, { ...init, credentials: "omit", headers: Object.fromEntries(headers) });
}

/** An `EventSource` that sends the key, which the browser's own cannot. It ends with the connection. */
export function openDaemonEvents(url: string): EventSource {
  const stop = new AbortController();
  const source = {
    readyState: 0, onopen: null as (() => void) | null, onerror: null as (() => void) | null,
    onmessage: null as ((message: { data: string }) => void) | null,
    close() {
      source.readyState = 2;
      stop.abort();
    },
  };
  async function read() {
    const response = await daemonFetch(url, { signal: stop.signal, cache: "no-store" });
    if (!response.ok || !response.body) return;
    source.readyState = 1;
    source.onopen?.();
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let rest = "";
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
      const blocks = (rest + part.value).split("\n\n");
      rest = blocks.pop()!;
      for (const block of blocks) {
        const data = block.split("\n").find((line) => line.startsWith("data: "));
        if (data && !stop.signal.aborted) source.onmessage?.({ data: data.slice(6) });
      }
    }
  }
  void read().catch(() => undefined).then(() => {
    if (stop.signal.aborted) return;
    source.readyState = 2;
    source.onerror?.();
  });
  return source as unknown as EventSource;
}

/** Saves a file the daemon answers with, under the name it gives. A plain link cannot send the key. */
export async function downloadFromDaemon(url: string): Promise<void> {
  // A download can outlive the sheet, but it cannot save a file after the page goes away.
  const stop = new AbortController();
  const onHide = () => stop.abort();
  window.addEventListener("pagehide", onHide, { once: true });
  try {
    const response = await daemonFetch(url, { signal: stop.signal });
    if (!response.ok) throw new Error(`Diffpanel answered ${response.status}`);
    const file = await response.blob();
    stop.signal.throwIfAborted();
    const link = document.createElement("a");
    link.href = URL.createObjectURL(file);
    link.download = /filename="([^"]+)"/.exec(response.headers.get("content-disposition") ?? "")?.[1] ?? "";
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
  } finally {
    window.removeEventListener("pagehide", onHide);
  }
}

/** The address of a stored picture with the pass that opens pictures alone, since an `<img>` cannot send the key. */
export function pictureUrl(address: string): string {
  if (gone) return "data:,";
  return pass === "" ? address : `${address}${address.includes("?") ? "&" : "?"}pass=${pass}`;
}

/** Reads what the page needs to start, and puts back what it kept in the browser before the daemon's address changed. */
export async function restorePage(): Promise<{ links: string }> {
  const response = await daemonFetch("/api/page", { cache: "no-store" });
  if (!response.ok) throw new Error(`Diffpanel answered ${response.status}`);
  const { links, pictures, kept } = await response.json() as { links: string; pictures: string; kept: Record<string, string> };
  pass = pictures;
  for (const [name, value] of Object.entries(kept)) keepHere(name, value);
  return { links };
}

function keepHere(name: string, value: string): void {
  try {
    localStorage.setItem(name, value);
  } catch { /* The page still works when storage is blocked; the choice lasts until a reload. */ }
}

/** Remembers a choice of this page in the browser and, past a restart, in the daemon. */
export function keep(name: string, value: string): void {
  keepHere(name, value);
  if (!connection) return;
  const body = JSON.stringify({ name, value });
  void daemonFetch("/api/page", { method: "PUT", headers: { "content-type": "application/json" }, body }).catch(() => undefined);
}
