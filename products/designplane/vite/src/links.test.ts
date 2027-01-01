import { describe, expect, it, vi } from "vitest";
import {
  belowBase, followedLink, previewOf, resolveLink, startScreenLinks, type LinkClick, type LinkPage, type LinkTarget, type PreviewRoutes, type ScreenPath,
} from "./links.js";

const ROUTES: PreviewRoutes = { base: "/", framePrefix: "/__designplane/frame/", screenPrefix: "/__designplane/screen/" };
const BASED: PreviewRoutes = { ...ROUTES, base: "/app/" };
const SCREENS: ScreenPath[] = [{ name: "landing", path: "/" }, { name: "pricing", path: "/pricing" }, { name: "drafts", path: null }];
const ORIGIN = "http://localhost:5173";

function anchor(href: string, attributes: Record<string, string> = {}, page = `${ORIGIN}/__designplane/screen/landing`) {
  const all: Record<string, string> = { href, ...attributes };
  return {
    tagName: "A",
    href: new URL(href, page).href,
    getAttribute: (name: string) => all[name] ?? null,
    hasAttribute: (name: string) => name in all,
  };
}

function click(path: readonly unknown[], fields: Partial<LinkClick> = {}): LinkClick & { prevented: boolean } {
  const event = {
    button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, defaultPrevented: false, prevented: false,
    preventDefault() {
      event.prevented = true;
    },
    composedPath: () => path,
    ...fields,
  };
  return event;
}

describe("preview routes", () => {
  it("reads a path below the base", () => {
    expect(belowBase("/pricing", "/")).toBe("/pricing");
    expect(belowBase("/app/pricing", "/app/")).toBe("/pricing");
    expect(belowBase("/app/", "/app/")).toBe("/");
    expect(belowBase("/app", "/app/")).toBe("/");
    expect(belowBase("/application", "/app/")).toBeNull();
    expect(belowBase("/pricing", "/app/")).toBeNull();
  });

  it("tells a screen's page and a frame's page from the app's pages", () => {
    expect(previewOf("/__designplane/screen/landing", ROUTES)).toEqual({ screen: "landing", whole: true });
    expect(previewOf("/__designplane/frame/landing/nav", ROUTES)).toEqual({ screen: "landing", whole: false });
    expect(previewOf("/app/__designplane/screen/_", BASED)).toEqual({ screen: "_", whole: true });
    expect(previewOf("/pricing", ROUTES)).toBeNull();
    expect(previewOf("/__designplane/screen/landing", BASED)).toBeNull();
  });
});

describe("resolveLink", () => {
  const resolve = (href: string, page: string, routes = ROUTES) => resolveLink(new URL(href, `${ORIGIN}${page}`), new URL(`${ORIGIN}${page}`), routes, SCREENS);

  it("leads a link to a screen's path to that screen's preview", () => {
    expect(resolve("/pricing", "/__designplane/screen/landing")).toEqual({
      kind: "screen", screen: "pricing", path: "/pricing", url: `${ORIGIN}/__designplane/screen/pricing`,
    });
    expect(resolve("/", "/__designplane/screen/pricing")).toMatchObject({ screen: "landing", url: `${ORIGIN}/__designplane/screen/landing` });
  });

  it("makes nothing of a trailing slash, and keeps the link's query and fragment", () => {
    expect(resolve("/pricing/?plan=pro&iterbar=x:y#faq", "/__designplane/screen/landing")).toEqual({
      kind: "screen", screen: "pricing", path: "/pricing/?plan=pro&iterbar=x:y#faq", url: `${ORIGIN}/__designplane/screen/pricing?plan=pro#faq`,
    });
  });

  it("keeps the variants and the tile mark the preview was opened with", () => {
    expect(resolve("/pricing?plan=pro", "/__designplane/screen/landing?iterbar=hero:bold,cta:b&designplane=1&other=1#dp=nonce&parent=x")).toMatchObject({
      url: `${ORIGIN}/__designplane/screen/pricing?plan=pro&iterbar=hero:bold,cta:b&designplane=1`,
    });
  });

  it("reads the link and writes the preview below the dev server's base", () => {
    expect(resolve("/app/pricing/", "/app/__designplane/screen/landing", BASED)).toEqual({
      kind: "screen", screen: "pricing", path: "/pricing/", url: `${ORIGIN}/app/__designplane/screen/pricing`,
    });
    expect(resolve("/app", "/app/__designplane/screen/pricing", BASED)).toMatchObject({ screen: "landing" });
    expect(resolve("/pricing", "/app/__designplane/screen/landing", BASED)).toBeNull();
  });

  it("scrolls on the screen's own page, and opens the whole screen from one of its frames", () => {
    expect(resolve("/#features", "/__designplane/screen/landing")).toEqual({ kind: "same", hash: "#features" });
    expect(resolve("/", "/__designplane/screen/landing")).toEqual({ kind: "same", hash: "" });
    expect(resolve("/#features", "/__designplane/frame/landing/nav")).toMatchObject({ kind: "screen", screen: "landing", url: `${ORIGIN}/__designplane/screen/landing#features` });
  });

  it("leaves every other link to the browser", () => {
    expect(resolve("/about", "/__designplane/screen/landing")).toBeNull();
    expect(resolve("/pricing/table", "/__designplane/screen/landing")).toBeNull();
    expect(resolve("https://example.com/pricing", "/__designplane/screen/landing")).toBeNull();
    // An app page keeps its own links: only the previews stand in for the app.
    expect(resolve("/pricing", "/")).toBeNull();
    expect(resolve("/pricing", "/about")).toBeNull();
  });
});

describe("followedLink", () => {
  it("finds the link a plain click is on, through the elements inside it", () => {
    expect(followedLink(click([{ tagName: "SPAN" }, anchor("/pricing"), { tagName: "NAV" }]))?.href).toBe(`${ORIGIN}/pricing`);
  });

  it("leaves a click with a modifier key, another button, or one the page already used", () => {
    const path = [anchor("/pricing")];
    for (const fields of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }, { defaultPrevented: true }]) {
      expect(followedLink(click(path, fields)), JSON.stringify(fields)).toBeNull();
    }
  });

  it("leaves a link that opens elsewhere, downloads, or names a fragment of this page", () => {
    expect(followedLink(click([anchor("/pricing", { target: "_blank" })]))).toBeNull();
    expect(followedLink(click([anchor("/pricing", { target: "preview" })]))).toBeNull();
    expect(followedLink(click([anchor("/pricing", { download: "" })]))).toBeNull();
    expect(followedLink(click([anchor("#features")]))).toBeNull();
    expect(followedLink(click([anchor("/pricing", { target: "_self" })]))).not.toBeNull();
    expect(followedLink(click([{ tagName: "BUTTON" }]))).toBeNull();
  });
});

describe("startScreenLinks", () => {
  function page(path: string, screens: unknown = { screens: SCREENS }) {
    let listener: ((click: LinkClick) => void) | null = null;
    const fake = {
      href: () => `${ORIGIN}${path}`,
      assign: vi.fn<(url: string) => void>(),
      scrollTo: vi.fn<(hash: string) => void>(),
      onClick(each: (click: LinkClick) => void) {
        listener = each;
        return () => {
          listener = null;
        };
      },
      fetchScreens: vi.fn<LinkPage["fetchScreens"]>(async () => screens),
    };
    const press = (href: string, attributes: Record<string, string> = {}, fields: Partial<LinkClick> = {}) => {
      const event = click([anchor(href, attributes, fake.href())], fields);
      listener?.(event);
      return event;
    };
    return { fake, press, listening: () => listener !== null };
  }
  const settled = () => new Promise((done) => setTimeout(done, 0));
  const options = { routes: ROUTES, screensUrl: "/__designplane/screens.json" };

  it("does nothing on a page of the app", () => {
    const { fake, listening } = page("/pricing");
    expect(startScreenLinks({ ...options, page: fake })).toBeNull();
    expect(listening()).toBe(false);
    expect(fake.fetchScreens).not.toHaveBeenCalled();
  });

  it("loads the other screen's preview from a preview in a tab of its own", async () => {
    const { fake, press } = page("/__designplane/screen/landing?iterbar=hero:bold");
    startScreenLinks({ ...options, page: fake });
    await settled();
    expect(fake.fetchScreens).toHaveBeenCalledWith("/__designplane/screens.json");
    const event = press("/pricing#faq");
    expect(event.prevented).toBe(true);
    await settled();
    expect(fake.assign).toHaveBeenCalledWith(`${ORIGIN}/__designplane/screen/pricing?iterbar=hero:bold#faq`);
  });

  it("tells the canvas from a tile, and stays on its page", async () => {
    const { fake, press } = page("/__designplane/screen/landing?designplane=1");
    const announce = vi.fn<(target: Extract<LinkTarget, { kind: "screen" }>) => Promise<boolean>>(async () => true);
    startScreenLinks({ ...options, page: fake, announce });
    await settled();
    expect(press("/pricing/").prevented).toBe(true);
    await settled();
    expect(announce).toHaveBeenCalledWith(expect.objectContaining({ screen: "pricing", path: "/pricing/" }));
    expect(fake.assign).not.toHaveBeenCalled();
  });

  it("loads the preview itself when no canvas listens", async () => {
    const { fake, press } = page("/__designplane/frame/landing/nav");
    const announce = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(false).mockRejectedValueOnce(new Error("gone"));
    startScreenLinks({ ...options, page: fake, announce });
    await settled();
    press("/pricing");
    press("/");
    await settled();
    expect(fake.assign.mock.calls).toEqual([[`${ORIGIN}/__designplane/screen/pricing`], [`${ORIGIN}/__designplane/screen/landing`]]);
  });

  it("scrolls for a link to the screen the page shows", async () => {
    const { fake, press } = page("/__designplane/screen/landing");
    startScreenLinks({ ...options, page: fake });
    await settled();
    expect(press("/#features").prevented).toBe(true);
    expect(fake.scrollTo).toHaveBeenCalledWith("#features");
    expect(fake.assign).not.toHaveBeenCalled();
  });

  it("leaves links to no screen, modified clicks and links that open elsewhere to the browser", async () => {
    const { fake, press } = page("/__designplane/screen/landing");
    startScreenLinks({ ...options, page: fake });
    await settled();
    expect(press("/about").prevented).toBe(false);
    expect(press("#features").prevented).toBe(false);
    expect(press("/pricing", { target: "_blank" }).prevented).toBe(false);
    expect(press("/pricing", {}, { metaKey: true }).prevented).toBe(false);
    expect(press("https://example.com/pricing").prevented).toBe(false);
    await settled();
    expect(fake.assign).not.toHaveBeenCalled();
  });

  it("reads the paths again on refresh, keeps the last ones when that fails, and stops on dispose", async () => {
    const { fake, press, listening } = page("/__designplane/screen/landing", { screens: [{ name: "pricing", path: null }, { name: 7 }, null] });
    const links = startScreenLinks({ ...options, page: fake })!;
    await settled();
    expect(press("/pricing").prevented).toBe(false);
    fake.fetchScreens.mockResolvedValueOnce({ screens: SCREENS });
    await links.refresh();
    expect(press("/pricing").prevented).toBe(true);
    fake.fetchScreens.mockRejectedValueOnce(new Error("offline"));
    await links.refresh();
    expect(press("/pricing").prevented).toBe(true);
    links.dispose();
    expect(listening()).toBe(false);
  });
});
