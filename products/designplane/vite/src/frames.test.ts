import { join, resolve } from "node:path";
import type { Frame } from "@designplane/core";
import { describe, expect, it } from "vitest";
import {
  fileImport, frameFilesGlob, frameIdOfModule, frameIdOfWrappedModule, frameModuleCode, frameNotFoundHtml, framePageHtml, frameSources, matchFrameRoute,
  matchScreenRoute, projectFile, scanEntries, screenModuleCode, screenNotFoundHtml, screenOfModule, screenPageHtml, wrappedFrameCode, wrappedModuleId,
  type FrameSources,
} from "./frames.js";

const hero: Frame = {
  id: "landing/hero", screen: "landing", name: "hero", framework: "svelte",
  filePath: "src/design/landing/hero.frame.svelte", urlPath: "/__designplane/frame/landing/hero", warnings: [],
};
const table: Frame = {
  id: "pricing/table", screen: "pricing", name: "table", framework: "react",
  filePath: "src/design/pricing/table.frame.tsx", urlPath: "/__designplane/frame/pricing/table", warnings: [],
};
const sources = (frame: Frame, more: Partial<FrameSources> = {}): FrameSources => ({
  frame, file: `/project/${frame.filePath}`, setup: ["/project/src/app.css"], wrapper: null, ...more,
});

describe("frame routes and module ids", () => {
  it("reads the frame id from a frame route", () => {
    expect(matchFrameRoute("/__designplane/frame/landing/hero")).toEqual({ id: "landing/hero", requested: "landing/hero" });
    expect(matchFrameRoute("/__designplane/frame/_/card")).toEqual({ id: "_/card", requested: "_/card" });
    expect(matchFrameRoute("/__designplane/frame/landing%2Fhero")).toEqual({ id: "landing/hero", requested: "landing/hero" });
  });

  it("tells a frame route with a bad id from a path that is no frame route", () => {
    expect(matchFrameRoute("/__designplane/frame/Landing/Hero")).toEqual({ id: null, requested: "Landing/Hero" });
    expect(matchFrameRoute("/__designplane/frame/hero")).toEqual({ id: null, requested: "hero" });
    expect(matchFrameRoute("/__designplane/frame/a/b/c")).toEqual({ id: null, requested: "a/b/c" });
    expect(matchFrameRoute("/__designplane/frame/../../etc/passwd")?.id).toBeNull();
    expect(matchFrameRoute("/__designplane/frame/%E0%A4%A")).toEqual({ id: null, requested: "%E0%A4%A" });
    expect(matchFrameRoute("/__designplane/frames.json")).toBeNull();
    expect(matchFrameRoute("/landing")).toBeNull();
  });

  it("maps a frame id to its modules and back", () => {
    expect(frameIdOfModule("virtual:designplane/frame/landing/hero")).toBe("landing/hero");
    expect(frameIdOfModule("\0virtual:designplane/frame/_/card")).toBe("_/card");
    expect(frameIdOfModule("virtual:designplane/frame/landing")).toBeNull();
    expect(frameIdOfModule("virtual:other/frame/landing/hero")).toBeNull();
    expect(wrappedModuleId("landing/hero")).toBe("virtual:designplane/wrapped/landing/hero.svelte");
    expect(frameIdOfWrappedModule(wrappedModuleId("landing/hero"))).toBe("landing/hero");
    expect(frameIdOfWrappedModule("virtual:designplane/wrapped/landing/hero")).toBeNull();
    expect(frameIdOfWrappedModule("virtual:designplane/frame/landing/hero")).toBeNull();
  });

  it("reads the screen from a screen route, and tells a bad name from a path that is no screen route", () => {
    expect(matchScreenRoute("/__designplane/screen/landing")).toEqual({ screen: "landing", requested: "landing" });
    expect(matchScreenRoute("/__designplane/screen/_")).toEqual({ screen: "_", requested: "_" });
    expect(matchScreenRoute("/__designplane/screen/Landing")).toEqual({ screen: null, requested: "Landing" });
    expect(matchScreenRoute("/__designplane/screen/landing/hero")).toEqual({ screen: null, requested: "landing/hero" });
    expect(matchScreenRoute("/__designplane/screen/..%2F..%2Fetc")?.screen).toBeNull();
    expect(matchScreenRoute("/__designplane/screen/%E0%A4%A")).toEqual({ screen: null, requested: "%E0%A4%A" });
    expect(matchScreenRoute("/__designplane/screen/")).toEqual({ screen: null, requested: "" });
    expect(matchScreenRoute("/__designplane/frame/landing/hero")).toBeNull();
    expect(matchScreenRoute("/landing")).toBeNull();
  });

  it("maps a screen to its module and back", () => {
    expect(screenOfModule("virtual:designplane/screen/landing")).toBe("landing");
    expect(screenOfModule("\0virtual:designplane/screen/_")).toBe("_");
    expect(screenOfModule("virtual:designplane/screen/landing/hero")).toBeNull();
    expect(screenOfModule("virtual:designplane/frame/landing/hero")).toBeNull();
  });

  it("imports a file by its absolute path", () => {
    expect(fileImport("/project/src/app.css")).toBe("/@fs/project/src/app.css");
    expect(fileImport("C:/project/src/app.css")).toBe("/@fs/C:/project/src/app.css");
  });
});

describe("frameSources", () => {
  const root = resolve("/project");

  it("resolves the frame, the setup entries and a wrapper of the frame's framework", () => {
    expect(frameSources(root, hero, { setup: ["src/app.css", "src/fonts.ts"], wrapper: "src/design/Wrapper.svelte" })).toEqual({
      frame: hero,
      file: join(root, "src/design/landing/hero.frame.svelte"),
      setup: [join(root, "src/app.css"), join(root, "src/fonts.ts")],
      wrapper: join(root, "src/design/Wrapper.svelte"),
    });
    expect(frameSources(root, table, { wrapper: "src/design/Wrapper.tsx" }).wrapper).toBe(join(root, "src/design/Wrapper.tsx"));
    expect(frameSources(root, table, {})).toEqual({ frame: table, file: join(root, table.filePath), setup: [], wrapper: null });
  });

  it("leaves out a wrapper written for the other framework", () => {
    expect(frameSources(root, hero, { wrapper: "src/design/Wrapper.tsx" }).wrapper).toBeNull();
    expect(frameSources(root, table, { wrapper: "src/design/Wrapper.svelte" }).wrapper).toBeNull();
  });

  it("refuses a setup entry or wrapper outside the project", () => {
    expect(() => frameSources(root, hero, { setup: ["../secrets.css"] })).toThrow(/setup "\.\.\/secrets\.css" must be a path inside the project/);
    expect(() => frameSources(root, hero, { wrapper: "../../Wrapper.svelte" })).toThrow(/wrapper/);
    expect(() => projectFile(root, resolve("/etc/passwd"), "setup")).toThrow(/inside the project/);
  });
});

describe("generated modules", () => {
  it("mounts a Svelte frame after the project's setup, then loads the client", () => {
    expect(frameModuleCode(sources(hero))).toBe(`import "/@fs/project/src/app.css";
import { mount } from "svelte";
import Frame from "/@fs/project/src/design/landing/hero.frame.svelte";

mount(Frame, { target: document.getElementById("designplane-frame") });

import "@designplane/vite/client";
`);
  });

  it("mounts a wrapped Svelte frame through a Svelte component that gives the frame to the wrapper as children", () => {
    const wrapped = sources(hero, { setup: [], wrapper: "/project/src/design/Wrapper.svelte" });
    expect(frameModuleCode(wrapped)).toBe(`import { mount } from "svelte";
import Frame from "virtual:designplane/wrapped/landing/hero.svelte";

mount(Frame, { target: document.getElementById("designplane-frame") });

import "@designplane/vite/client";
`);
    expect(wrappedFrameCode({ ...wrapped, wrapper: wrapped.wrapper! })).toBe(`<script>
  import Wrapper from "/@fs/project/src/design/Wrapper.svelte";
  import Frame from "/@fs/project/src/design/landing/hero.frame.svelte";
</script>

<Wrapper><Frame /></Wrapper>
`);
  });

  it("renders a React frame without JSX", () => {
    expect(frameModuleCode(sources(table, { setup: [] }))).toBe(`import { createElement } from "react";
import { createRoot } from "react-dom/client";
import Frame from "/@fs/project/src/design/pricing/table.frame.tsx";

createRoot(document.getElementById("designplane-frame")).render(createElement(Frame));

import "@designplane/vite/client";
`);
  });

  it("renders a wrapped React frame as the wrapper's child", () => {
    expect(frameModuleCode(sources(table, { wrapper: "/project/src/design/Wrapper.tsx" }))).toBe(`import "/@fs/project/src/app.css";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import Frame from "/@fs/project/src/design/pricing/table.frame.tsx";
import Wrapper from "/@fs/project/src/design/Wrapper.tsx";

createRoot(document.getElementById("designplane-frame")).render(createElement(Wrapper, null, createElement(Frame)));

import "@designplane/vite/client";
`);
  });

  it("mounts every frame of a screen in order, each in an element of its own, and reloads on another order", () => {
    const nav: Frame = { ...hero, id: "landing/nav", name: "nav", filePath: "src/design/landing/nav.frame.svelte", urlPath: "/__designplane/frame/landing/nav" };
    expect(screenModuleCode("landing", [sources(nav), sources(hero)])).toBe(`import "/@fs/project/src/app.css";
import { mount } from "svelte";
import Frame0 from "/@fs/project/src/design/landing/nav.frame.svelte";
import Frame1 from "/@fs/project/src/design/landing/hero.frame.svelte";

const page = document.getElementById("designplane-frame");
function part(frameId) {
  const element = document.createElement("div");
  element.dataset.designplaneFrame = frameId;
  page.append(element);
  return element;
}
mount(Frame0, { target: part("landing/nav") });
mount(Frame1, { target: part("landing/hero") });

if (import.meta.hot) {
  import.meta.hot.on("designplane:screens", (screens) => {
    if (JSON.stringify(screens["landing"] ?? []) !== "[\\"landing/nav\\",\\"landing/hero\\"]") location.reload();
  });
}

import "@designplane/vite/client";
`);
  });

  it("puts Svelte and React frames on one screen page, each with the wrapper of its framework", () => {
    const card: Frame = { ...table, id: "landing/card", screen: "landing", name: "card", filePath: "src/design/landing/card.frame.tsx" };
    const code = screenModuleCode("landing", [
      sources(hero, { setup: [], wrapper: "/project/src/design/Wrapper.svelte" }),
      sources(card, { setup: [], wrapper: "/project/src/design/Wrapper.tsx" }),
      sources({ ...card, id: "landing/plain" }, { setup: [] }),
    ]);
    expect(code.split("\n").slice(0, 7)).toEqual([
      'import { mount } from "svelte";',
      'import { createElement } from "react";',
      'import { createRoot } from "react-dom/client";',
      'import Frame0 from "virtual:designplane/wrapped/landing/hero.svelte";',
      'import Frame1 from "/@fs/project/src/design/landing/card.frame.tsx";',
      'import Wrapper1 from "/@fs/project/src/design/Wrapper.tsx";',
      'import Frame2 from "/@fs/project/src/design/landing/card.frame.tsx";',
    ]);
    expect(code).toContain('mount(Frame0, { target: part("landing/hero") });\ncreateRoot(part("landing/card")).render(createElement(Wrapper1, null, createElement(Frame1)));\ncreateRoot(part("landing/plain")).render(createElement(Frame2));');
  });

  it("quotes paths, so one with a quote or a line break stays a string", () => {
    const code = frameModuleCode(sources(hero, { setup: ['/project/src/a".css', "/project/src/b\n.css"] }));
    expect(code).toContain('import "/@fs/project/src/a\\".css";');
    expect(code).toContain('import "/@fs/project/src/b\\n.css";');
  });
});

describe("pages", () => {
  it("gives a frame a page with its mount point and its module", () => {
    expect(framePageHtml(hero)).toBe(`<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>landing/hero</title>
  </head>
  <body>
    <div id="designplane-frame"></div>
    <script type="module" src="/@id/virtual:designplane/frame/landing/hero"></script>
  </body>
</html>
`);
  });

  it("gives a screen a page with the same mount point and the screen's module", () => {
    const html = screenPageHtml("landing");
    expect(html).toContain("<title>landing (whole screen)</title>");
    expect(html).toContain('    <div id="designplane-frame"></div>\n    <script type="module" src="/@id/virtual:designplane/screen/landing"></script>');
  });

  it("lists the known screens on the page for an unknown one, below Vite's base", () => {
    const html = screenNotFoundHtml("<b>home</b>", [{ name: "landing", frames: ["landing/nav", "landing/hero"] }, { name: "_", frames: ["_/card"] }], "/app/");
    expect(html).toContain("<h1>No screen named <code>&lt;b&gt;home&lt;/b&gt;</code></h1>");
    expect(html).toContain('<li><a href="/app/__designplane/screen/landing">landing</a> <small>landing/nav, landing/hero</small></li>');
    expect(html).toContain('<a href="/app/__designplane/screen/_">_</a>');
    expect(screenNotFoundHtml("home", [], "/")).toContain("This project has no frames yet.");
    expect(screenNotFoundHtml("home", [], "/")).not.toContain("<ul>");
  });

  it("lists the known frames on the page for an unknown one, below Vite's base", () => {
    const html = frameNotFoundHtml("landing/<b>hero</b>", [hero, table], "/app/");
    expect(html).toContain("<h1>No frame named <code>landing/&lt;b&gt;hero&lt;/b&gt;</code></h1>");
    expect(html).toContain('<li><a href="/app/__designplane/frame/landing/hero">landing/hero</a> <small>src/design/landing/hero.frame.svelte</small></li>');
    expect(html).toContain('<li><a href="/app/__designplane/frame/pricing/table">pricing/table</a>');
    expect(frameNotFoundHtml("x/y", [hero], "/")).toContain('<a href="/__designplane/frame/landing/hero">');
  });

  it("says so when the project has no frames", () => {
    const html = frameNotFoundHtml("landing/hero", [], "/");
    expect(html).toContain("This project has no frames yet.");
    expect(html).not.toContain("<ul>");
  });
});

describe("the dependency scan", () => {
  it("names every frame file relative to Vite's root", () => {
    const root = resolve("/work/app");
    expect(frameFilesGlob(root, root, "src/design")).toBe("src/design/**/*.frame.{svelte,tsx,jsx}");
    expect(frameFilesGlob(root, join(root, "packages/site"), "frames")).toBe("packages/site/frames/**/*.frame.{svelte,tsx,jsx}");
    expect(frameFilesGlob(root, root, ".")).toBe("**/*.frame.{svelte,tsx,jsx}");
  });

  it("keeps what Vite would scan and adds the frames", () => {
    const glob = "src/design/**/*.frame.{svelte,tsx,jsx}";
    expect(scanEntries({}, glob)).toEqual(["**/*.html", glob]);
    expect(scanEntries({ input: "admin.html" }, glob)).toEqual(["admin.html", glob]);
    expect(scanEntries({ input: ["a.html", "b.html"] }, glob)).toEqual(["a.html", "b.html", glob]);
    expect(scanEntries({ input: { main: "index.html" } }, glob)).toEqual(["index.html", glob]);
    // Vite joins the project's own entries with these.
    expect(scanEntries({ entries: ["src/main.ts"] }, glob)).toEqual([glob]);
  });
});
