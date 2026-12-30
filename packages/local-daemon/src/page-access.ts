import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { readFile, rename, rm } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tokenMatches } from "./access.js";
import { writeNewFile } from "./daemon-file.js";
import type { LocalDaemonInfo, LocalRouteContext } from "./daemon.js";
import { sendJson } from "./http.js";
import { OPEN_FRAGMENT, OPEN_PATH, PROOF_PATH } from "./page-key.js";
import { daemonOrigin } from "./page.js";

export interface PageAccessOptions {
  /** The file that opens the page, in the daemon's data directory. Only its owner can read it. */
  readonly openFile: string;
  /** Paths that answer with the bare document, which holds nothing of the user's. A navigation from anywhere opens them. */
  readonly isPage: (pathname: string) => boolean;
  /** Paths of the document's own scripts, styles and pictures. Only the page itself loads them without the key. */
  readonly isAsset: (pathname: string) => boolean;
  /** Paths a picture element reads with `picturePass` in the query, because it cannot send the key. */
  readonly isPicture?: (pathname: string) => boolean;
  /** The `POST` path where a page without the key asks its user's own browser to open `openFile`. Its handler gives nothing away. */
  readonly askPath?: string;
}

export interface PageAccess {
  /** Give this to `startLocalDaemon` as `readToken`. */
  readToken(request: IncomingMessage): string | null;
  /** Tells the access where the daemon listens. Until then every request is judged by its credential alone. */
  listening(info: LocalDaemonInfo): void;
  /** Opens the paths of `isPicture` as the query's `pass`, for the page's own pictures alone. New at each start. */
  readonly picturePass: string;
  /** Writes the file that opens the page, at `target` when that is one of the paths of `isPage`. */
  publish(target?: string): Promise<void>;
  /** The handler of `POST` `OPEN_PATH`: gives the page the daemon's key for its code. */
  open(context: LocalRouteContext<LocalDaemonInfo>): Promise<void>;
  /** The handler of `GET` `PROOF_PATH`/:value, open to the page without the key: shows that this daemon holds it. */
  prove(context: LocalRouteContext<LocalDaemonInfo>, params: LocalRouteContext<LocalDaemonInfo>["params"]): void;
  /** Removes the file, when `publish` wrote one. */
  close(): Promise<void>;
}

const newCode = () => randomBytes(32).toString("hex");
const ADDRESS = new RegExp(`http://127\\.0\\.0\\.1:\\d+/[^"#]*${OPEN_FRAGMENT}[0-9a-f]{64}`);

function bearerToken(request: IncomingMessage): string | null {
  return /^Bearer ([^\s]+)$/.exec(request.headers.authorization ?? "")?.[1] ?? null;
}

/** The address in a file `publish` wrote, which opens the page once; `null` when there is no such file. */
export async function readOpenAddress(openFile: string): Promise<string | null> {
  return ADDRESS.exec(await readFile(openFile, "utf8").catch(() => ""))?.[0] ?? null;
}

/**
 * Lets only the daemon's own user open the page it serves. Every request needs the daemon's token, the page's own
 * included; the headers a browser sets are no proof, since any local program can send them. Without it only the bare
 * document and its assets are served.
 *
 * The user opens `openFile`, which leads to the page with a code in the fragment. The page trades the code for the
 * token (`takePageKey`) and sends that with each request. A code works once: the file then gets a new one, so the
 * file opens the page as often as its owner likes, and an address left in a browser's history opens nothing.
 */
export function createPageAccess(options: PageAccessOptions): PageAccess {
  let info: LocalDaemonInfo | undefined;
  /** Codes no page has used yet. Each written file has its own; `current` is that of the file as it is now. */
  let codes: string[] = [];
  let current = "";
  let writing: Promise<unknown> = Promise.resolve();
  let published = false;
  const picturePass = newCode();

  /** One file at a time, in the order asked. */
  function inTurn(step: () => Promise<void> | void): Promise<void> {
    const done = writing.then(step);
    writing = done.catch(() => undefined);
    return done;
  }

  async function write(target = "/"): Promise<void> {
    if (!info) throw new Error("The daemon does not listen yet");
    const origin = daemonOrigin(info);
    const url = URL.parse(target, origin);
    const code = newCode();
    codes.push(code);
    // A parsed path holds no quote or angle bracket, so it cannot leave the script below.
    const address = `${origin}${url?.origin === origin && options.isPage(url.pathname) ? url.pathname : "/"}${OPEN_FRAGMENT}${code}`;
    const staged = `${options.openFile}.${randomUUID()}.tmp`;
    await writeNewFile(staged, `<!doctype html>\n<meta charset="utf-8">\n<title>Opening</title>\n<script>location.replace(${JSON.stringify(address)});</script>\n`, 0o600);
    try {
      await rename(staged, options.openFile);
    } catch (error) {
      await rm(staged, { force: true });
      throw error;
    }
    current = code;
    published = true;
  }

  return {
    picturePass,
    publish: (target) => inTurn(() => write(target)),
    listening(address) {
      info = address;
    },

    readToken(request) {
      const { headers } = request;
      const presented = bearerToken(request);
      if (!info) return presented;
      const origin = daemonOrigin(info);
      if (headers.origin !== undefined && headers.origin !== origin) return presented;
      const reads = request.method === "GET" || request.method === "HEAD";
      const url = URL.parse(request.url ?? "", origin);
      const pathname = url?.pathname ?? "";
      const fromOwnPage = headers["sec-fetch-site"] === "same-origin" && (reads || headers.origin === origin);
      const navigates = request.method === "GET" && headers["sec-fetch-mode"] === "navigate" && headers["sec-fetch-dest"] === "document" && options.isPage(pathname);
      if (!fromOwnPage && !navigates) return presented;
      // The access check that follows looks for a browser's origin in the allow-list; this is the daemon's own page.
      delete headers.origin;
      delete headers["sec-fetch-site"];
      if (headers.authorization !== undefined) {
        const opens = request.method === "POST" && pathname === OPEN_PATH && codes.some((code) => tokenMatches(presented, code));
        return opens ? info.token : presented;
      }
      if (fromOwnPage && request.method === "POST" && pathname === options.askPath) return info.token;
      if (fromOwnPage && reads && options.isPicture?.(pathname) && tokenMatches(url!.searchParams.get("pass"), picturePass)) return info.token;
      return navigates || (reads && (options.isPage(pathname) || options.isAsset(pathname) || pathname.startsWith(`${PROOF_PATH}/`))) ? info.token : null;
    },

    async open({ request, response, headers, info: { token } }) {
      // Taken before anything is awaited, so that two requests cannot both use the code.
      const used = codes.find((code) => tokenMatches(bearerToken(request), code));
      codes = codes.filter((code) => code !== used);
      // With an older code the file stays: it leads to a page asked for since.
      if (used) await inTurn(() => current === used ? write() : undefined);
      sendJson(response, 200, { key: token }, headers);
    },

    prove({ response, headers, info: { token } }, { value = "" }) {
      sendJson(response, 200, { proof: createHmac("sha256", token).update(value).digest("base64") }, headers);
    },

    async close() {
      // Nothing is written from here on, and what is being written is removed too.
      info = undefined;
      await writing;
      if (published) await rm(options.openFile, { force: true });
    },
  };
}
