/**
 * Links between screens, for the pages the plugin serves (a frame's page and a screen's whole page). A screen may
 * have the path it will get in the app; a link to that path leads to the screen's preview instead of leaving the
 * preview for the app. Browser code: it imports nothing, and the plugin passes it the routes.
 */

/** A screen and the app path its layout entry gives it, already without trailing slashes; `null` without one. */
export interface ScreenPath {
  readonly name: string;
  readonly path: string | null;
}

/** Where the dev server serves the previews. */
export interface PreviewRoutes {
  /** Vite's `base`: `/`, or a path such as `/app/`. */
  readonly base: string;
  /** `/__designplane/frame/`, below the base. */
  readonly framePrefix: string;
  /** `/__designplane/screen/`, below the base. */
  readonly screenPrefix: string;
}

/** The query parameters a preview was opened with that the next preview keeps: the variants shown and the tile mark. */
const KEPT_PARAMETERS: ReadonlySet<string> = new Set(["iterbar", "designplane"]);

/** A path below Vite's `base`, starting with `/`; `null` for a path outside the base. */
export function belowBase(pathname: string, base: string): string | null {
  const prefix = base.endsWith("/") ? base : `${base}/`;
  if (prefix === "/") return pathname;
  if (pathname === prefix.slice(0, -1)) return "/";
  return pathname.startsWith(prefix) ? `/${pathname.slice(prefix.length)}` : null;
}

/** The preview a page is: the screen it shows, and whether it shows that screen whole. `null` for any other page. */
export function previewOf(pathname: string, routes: PreviewRoutes): { readonly screen: string; readonly whole: boolean } | null {
  const path = belowBase(pathname, routes.base);
  if (path === null) return null;
  if (path.startsWith(routes.screenPrefix)) return { screen: path.slice(routes.screenPrefix.length), whole: true };
  if (path.startsWith(routes.framePrefix)) return { screen: path.slice(routes.framePrefix.length).split("/", 1)[0] ?? "", whole: false };
  return null;
}

function parameterName(entry: string): string {
  try {
    return decodeURIComponent(entry.split("=", 1)[0]!.replaceAll("+", " "));
  } catch {
    return "";
  }
}

function entries(search: string, keep: (name: string) => boolean): string[] {
  return search.replace(/^\?/, "").split("&").filter((entry) => entry !== "" && keep(parameterName(entry)));
}

export type LinkTarget =
  /** A link to the screen this page already shows whole: only its fragment matters. */
  | { readonly kind: "same"; readonly hash: string }
  | {
    readonly kind: "screen";
    readonly screen: string;
    /** The link's own path below the base, with its query and fragment. */
    readonly path: string;
    /** The other screen's preview, with the link's query and fragment and this preview's variants. */
    readonly url: string;
  };

/**
 * Where a link clicked on `page` leads among the previews: `null` unless the page is a preview, the link stays on
 * its origin, and the link's path is a screen's path (a trailing slash makes no difference; query and fragment are
 * kept). Such a link is then left to the browser.
 */
export function resolveLink(link: URL, page: URL, routes: PreviewRoutes, screens: readonly ScreenPath[]): LinkTarget | null {
  if (link.origin !== page.origin) return null;
  const preview = previewOf(page.pathname, routes);
  const path = belowBase(link.pathname, routes.base);
  if (preview === null || path === null) return null;
  const wanted = path.replace(/\/+$/, "") || "/";
  const screen = screens.find((each) => each.path === wanted);
  if (!screen) return null;
  if (preview.whole && preview.screen === screen.name) return { kind: "same", hash: link.hash };
  const query = [...entries(link.search, (name) => !KEPT_PARAMETERS.has(name)), ...entries(page.search, (name) => KEPT_PARAMETERS.has(name))];
  const root = routes.base.replace(/\/$/, "");
  return {
    kind: "screen",
    screen: screen.name,
    path: `${path}${link.search}${link.hash}`,
    url: `${page.origin}${root}${routes.screenPrefix}${screen.name}${query.length > 0 ? `?${query.join("&")}` : ""}${link.hash}`,
  };
}

/** The parts of a click the link handling reads. */
export interface LinkClick {
  readonly button: number;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly defaultPrevented: boolean;
  preventDefault(): void;
  composedPath(): readonly unknown[];
}

interface Anchor {
  readonly href: string;
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
}

function isAnchor(node: unknown): node is Anchor {
  const candidate = node as { tagName?: unknown; href?: unknown; getAttribute?: unknown } | null;
  return typeof candidate === "object" && candidate !== null && candidate.tagName === "A"
    && typeof candidate.href === "string" && typeof candidate.getAttribute === "function";
}

/**
 * The URL a click follows in this window, or `null`: for a click the page or the picker already used, another
 * button, a click with a modifier key, a link that opens elsewhere or downloads, and a link that only names a
 * fragment of this page, which the browser scrolls to.
 */
export function followedLink(click: LinkClick): URL | null {
  if (click.defaultPrevented || click.button !== 0 || click.metaKey || click.ctrlKey || click.shiftKey || click.altKey) return null;
  const anchor = click.composedPath().find(isAnchor);
  if (!anchor) return null;
  const target = anchor.getAttribute("target");
  if ((target !== null && target !== "" && target !== "_self") || anchor.hasAttribute("download")) return null;
  if ((anchor.getAttribute("href") ?? "").trim().startsWith("#")) return null;
  try {
    return new URL(anchor.href);
  } catch {
    return null;
  }
}

/** What the link handling does on its page. Tests replace it. */
export interface LinkPage {
  /** The page's URL as it is now. */
  href(): string;
  /** Loads another page in this window, adding a history entry. */
  assign(url: string): void;
  /** Shows a fragment of this page, or its top for an empty one. `framed` pages keep their URL. */
  scrollTo(hash: string): void;
  onClick(listener: (click: LinkClick) => void): () => void;
  fetchScreens(url: string): Promise<unknown>;
}

export interface ScreenLinksOptions {
  readonly routes: PreviewRoutes;
  /** The dev server's list of screens and their paths. */
  readonly screensUrl: string;
  /**
   * Tells the canvas that frames this page about a link to another screen. Resolves to `false` when no canvas
   * listens: the page then loads the other screen's preview itself, as a page in a tab of its own does.
   */
  readonly announce?: (target: Extract<LinkTarget, { kind: "screen" }>) => Promise<boolean>;
  readonly page: LinkPage;
}

export interface ScreenLinks {
  /** Reads the screens' paths again, after the layout changed. */
  refresh(): Promise<void>;
  dispose(): void;
}

function screenPaths(body: unknown): ScreenPath[] {
  const screens = (body as { screens?: unknown } | null)?.screens;
  if (!Array.isArray(screens)) return [];
  return screens.flatMap((entry: Partial<ScreenPath> | null): ScreenPath[] =>
    entry && typeof entry.name === "string" && (typeof entry.path === "string" || entry.path === null) ? [{ name: entry.name, path: entry.path }] : []);
}

/**
 * Follows the links between screens on a preview page: `null` on any other page, which keeps its links as they are.
 * A link whose path is another screen's path loads that screen's preview, or, in a tile, asks the canvas to show it;
 * a link to the screen the page shows scrolls; every other link is the browser's.
 */
export function startScreenLinks(options: ScreenLinksOptions): ScreenLinks | null {
  const { routes, page } = options;
  if (previewOf(new URL(page.href()).pathname, routes) === null) return null;
  let screens: readonly ScreenPath[] = [];
  const refresh = async (): Promise<void> => {
    try {
      screens = screenPaths(await page.fetchScreens(options.screensUrl));
    } catch { /* The paths as last read stay in use. */ }
  };
  void refresh();

  const dispose = page.onClick((click) => {
    const link = followedLink(click);
    if (!link) return;
    const target = resolveLink(link, new URL(page.href()), routes, screens);
    if (!target) return;
    click.preventDefault();
    if (target.kind === "same") return page.scrollTo(target.hash);
    const announced = options.announce ? options.announce(target).catch(() => false) : Promise.resolve(false);
    void announced.then((shown) => {
      if (!shown) page.assign(target.url);
    });
  });
  return { refresh, dispose };
}
