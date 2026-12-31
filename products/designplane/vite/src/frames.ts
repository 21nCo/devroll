import { isAbsolute, join, relative, resolve } from "node:path";
import { FRAME_ROUTE_PREFIX, frameIdSchema, SCREEN_ROUTE_PREFIX, screenNameSchema, screenUrlPath, type Frame, type LayoutFile, type ProjectConfig } from "@designplane/core";
import { isInside, toPosix } from "@designplane/core/node";
import { FRAME_MOUNT_ID } from "./mount-id.js";

/** What a page imports to start the tile runtime (see README). */
export const CLIENT_ID = "@designplane/vite/client";
/** The module a frame's page loads: `virtual:designplane/frame/<screen>/<name>`. */
export const FRAME_MODULE_PREFIX = "virtual:designplane/frame/";
/**
 * The Svelte component that puts a frame inside the project's wrapper: `virtual:designplane/wrapped/<id>.svelte`.
 * Its resolved id keeps this form, without a null byte, so the Svelte plugin compiles it like a file.
 */
export const WRAPPED_MODULE_PREFIX = "virtual:designplane/wrapped/";
/** The module a screen's whole page loads: `virtual:designplane/screen/<screen>`. */
export const SCREEN_MODULE_PREFIX = "virtual:designplane/screen/";
/** Sent to the pages when frames are added, removed or reordered: the frame ids of every screen, in page order. */
export const SCREENS_EVENT = "designplane:screens";
const WRAPPED_MODULE_SUFFIX = ".svelte";
export { FRAME_MOUNT_ID };

const REACT_WRAPPER = /\.[cm]?[jt]sx?$/;

/** A glob for every frame file of the project, relative to Vite's root. */
export function frameFilesGlob(viteRoot: string, projectRoot: string, framesDirectory: string): string {
  const directory = toPosix(relative(resolve(viteRoot), resolve(projectRoot, framesDirectory)));
  return `${directory === "" ? "" : `${directory}/`}**/*.frame.{svelte,tsx,jsx}`;
}

/**
 * What to add to `optimizeDeps.entries` so that Vite's first scan reads the frame files too. Without it, a package
 * only frames import is found when the first tile loads: Vite then optimises again and reloads every page, and a tile
 * caught between the two sets of modules stays empty. Setting entries replaces Vite's default, so when the project sets
 * none this returns that default as well: `build.rollupOptions.input`, else every HTML file.
 */
export function scanEntries(user: { readonly entries?: unknown; readonly input?: unknown }, framesGlob: string): string[] {
  if (user.entries !== undefined) return [framesGlob];
  const { input } = user;
  const inputs = typeof input === "string" ? [input]
    : Array.isArray(input) ? input
      : typeof input === "object" && input !== null ? Object.values(input) : [];
  const own = inputs.filter((entry): entry is string => typeof entry === "string");
  return [...(own.length > 0 ? own : ["**/*.html"]), framesGlob];
}

/** The frame a dev server path names: `null` for a path that is not a frame route, `{ id: null }` for a bad id. */
export function matchFrameRoute(pathname: string): { readonly id: string | null; readonly requested: string } | null {
  if (!pathname.startsWith(FRAME_ROUTE_PREFIX)) return null;
  let requested = pathname.slice(FRAME_ROUTE_PREFIX.length);
  try {
    requested = decodeURIComponent(requested);
  } catch {
    return { id: null, requested };
  }
  return { id: frameIdSchema.safeParse(requested).success ? requested : null, requested };
}

/** The screen a dev server path names: `null` for a path that is not a screen route, `{ screen: null }` for a bad name. */
export function matchScreenRoute(pathname: string): { readonly screen: string | null; readonly requested: string } | null {
  if (!pathname.startsWith(SCREEN_ROUTE_PREFIX)) return null;
  let requested = pathname.slice(SCREEN_ROUTE_PREFIX.length);
  try {
    requested = decodeURIComponent(requested);
  } catch {
    return { screen: null, requested };
  }
  return { screen: screenNameSchema.safeParse(requested).success ? requested : null, requested };
}

/** The screen in a screen module's id, resolved or not; `null` for any other module. */
export function screenOfModule(id: string): string | null {
  const plain = id.startsWith("\0") ? id.slice(1) : id;
  if (!plain.startsWith(SCREEN_MODULE_PREFIX)) return null;
  const screen = plain.slice(SCREEN_MODULE_PREFIX.length);
  return screenNameSchema.safeParse(screen).success ? screen : null;
}

/** The frame id in a frame module's id, resolved or not; `null` for any other module. */
export function frameIdOfModule(id: string): string | null {
  const plain = id.startsWith("\0") ? id.slice(1) : id;
  if (!plain.startsWith(FRAME_MODULE_PREFIX)) return null;
  const frameId = plain.slice(FRAME_MODULE_PREFIX.length);
  return frameIdSchema.safeParse(frameId).success ? frameId : null;
}

export function wrappedModuleId(frameId: string): string {
  return `${WRAPPED_MODULE_PREFIX}${frameId}${WRAPPED_MODULE_SUFFIX}`;
}

/** The frame id in a wrapped-frame module's id; `null` for any other module. */
export function frameIdOfWrappedModule(id: string): string | null {
  if (!id.startsWith(WRAPPED_MODULE_PREFIX) || !id.endsWith(WRAPPED_MODULE_SUFFIX)) return null;
  const frameId = id.slice(WRAPPED_MODULE_PREFIX.length, -WRAPPED_MODULE_SUFFIX.length);
  return frameIdSchema.safeParse(frameId).success ? frameId : null;
}

/** How a module imports a file by its absolute path, whatever Vite's root is. */
export function fileImport(file: string): string {
  const path = toPosix(file);
  return `/@fs${path.startsWith("/") ? "" : "/"}${path}`;
}

/** A project-relative path from the Designplane config as an absolute path. Throws when it leaves the project. */
export function projectFile(projectRoot: string, path: string, field: string): string {
  const file = resolve(projectRoot, path);
  if (isAbsolute(path) || !isInside(resolve(projectRoot), file)) {
    throw new Error(`designplane.config: ${field} ${JSON.stringify(path)} must be a path inside the project`);
  }
  return file;
}

/** Whether the project's wrapper can wrap a frame of this framework: a Svelte component for Svelte, a JS or TS module for React. */
function wraps(wrapper: string, framework: Frame["framework"]): boolean {
  return framework === "svelte" ? wrapper.endsWith(".svelte") : REACT_WRAPPER.test(wrapper);
}

/** What the generated modules of one frame are made from. */
export interface FrameSources {
  readonly frame: Frame;
  /** The frame's file, absolute. */
  readonly file: string;
  /** Files imported before the frame, absolute, in order. */
  readonly setup: readonly string[];
  /** The component around the frame, absolute, or `null`. */
  readonly wrapper: string | null;
}

/** Resolves a frame and the project's `setup` and `wrapper` to files. A wrapper of the other framework is left out. */
export function frameSources(projectRoot: string, frame: Frame, config: ProjectConfig): FrameSources {
  const wrapper = config.wrapper !== undefined && wraps(config.wrapper, frame.framework)
    ? projectFile(projectRoot, config.wrapper, "wrapper") : null;
  return {
    frame,
    file: join(projectRoot, frame.filePath),
    setup: (config.setup ?? []).map((entry) => projectFile(projectRoot, entry, "setup")),
    wrapper,
  };
}

const MOUNT_TARGET = `document.getElementById(${JSON.stringify(FRAME_MOUNT_ID)})`;
const FRAMEWORK_IMPORTS: Readonly<Record<Frame["framework"], readonly string[]>> = {
  svelte: ['import { mount } from "svelte";'],
  react: ['import { createElement } from "react";', 'import { createRoot } from "react-dom/client";'],
};

function setupImports(setup: readonly string[]): string[] {
  return setup.map((file) => `import ${JSON.stringify(fileImport(file))};`);
}

/** What imports one frame and what mounts it into `target`. `suffix` keeps the names of several frames apart. */
function frameMount(sources: FrameSources, target: string, suffix = ""): { imports: string[]; mount: string } {
  const { frame, wrapper } = sources;
  if (frame.framework === "svelte") {
    const component = wrapper === null ? fileImport(sources.file) : wrappedModuleId(frame.id);
    return { imports: [`import Frame${suffix} from ${JSON.stringify(component)};`], mount: `mount(Frame${suffix}, { target: ${target} });` };
  }
  const imports = [`import Frame${suffix} from ${JSON.stringify(fileImport(sources.file))};`];
  if (wrapper !== null) imports.push(`import Wrapper${suffix} from ${JSON.stringify(fileImport(wrapper))};`);
  const element = wrapper === null ? `createElement(Frame${suffix})` : `createElement(Wrapper${suffix}, null, createElement(Frame${suffix}))`;
  return { imports, mount: `createRoot(${target}).render(${element});` };
}

/** The module a frame's page loads: the project's setup, then the frame mounted into the page, then the tile runtime. */
export function frameModuleCode(sources: FrameSources): string {
  const { imports, mount } = frameMount(sources, MOUNT_TARGET);
  return [
    ...setupImports(sources.setup), ...FRAMEWORK_IMPORTS[sources.frame.framework], ...imports,
    "", mount,
    "", `import ${JSON.stringify(CLIENT_ID)};`, "",
  ].join("\n");
}

/**
 * The module a screen's whole page loads: the project's setup once, then every frame of the screen mounted in
 * order, each into an element of its own inside the mount element, with the wrapper a frame's own page gives it.
 * Svelte and React frames can share the page. The page reloads when the dev server reports another order for the
 * screen; a change inside a frame is a hot update of that frame's own module.
 */
export function screenModuleCode(screen: string, frames: readonly FrameSources[]): string {
  const mounts = frames.map((sources, index) => frameMount(sources, `part(${JSON.stringify(sources.frame.id)})`, String(index)));
  const frameworks = (["svelte", "react"] as const).filter((framework) => frames.some(({ frame }) => frame.framework === framework));
  const order = JSON.stringify(frames.map(({ frame }) => frame.id));
  return [
    ...setupImports(frames[0]?.setup ?? []),
    ...frameworks.flatMap((framework) => FRAMEWORK_IMPORTS[framework]),
    ...mounts.flatMap(({ imports }) => imports),
    "",
    `const page = ${MOUNT_TARGET};`,
    "function part(frameId) {",
    '  const element = document.createElement("div");',
    "  element.dataset.designplaneFrame = frameId;",
    "  page.append(element);",
    "  return element;",
    "}",
    ...mounts.map(({ mount }) => mount),
    "",
    "if (import.meta.hot) {",
    `  import.meta.hot.on(${JSON.stringify(SCREENS_EVENT)}, (screens) => {`,
    `    if (JSON.stringify(screens[${JSON.stringify(screen)}] ?? []) !== ${JSON.stringify(order)}) location.reload();`,
    "  });",
    "}",
    "", `import ${JSON.stringify(CLIENT_ID)};`, "",
  ].join("\n");
}

/** The Svelte component that renders a frame as the children of the project's wrapper. */
export function wrappedFrameCode(sources: FrameSources & { readonly wrapper: string }): string {
  return [
    "<script>",
    `  import Wrapper from ${JSON.stringify(fileImport(sources.wrapper))};`,
    `  import Frame from ${JSON.stringify(fileImport(sources.file))};`,
    "</script>",
    "",
    "<Wrapper><Frame /></Wrapper>",
    "",
  ].join("\n");
}

const HTML_ESCAPES: Readonly<Record<string, string>> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (character) => HTML_ESCAPES[character]!);
}

function page(title: string, body: string): string {
  return [
    "<!doctype html>",
    '<html lang="en">',
    "  <head>",
    '    <meta charset="utf-8" />',
    '    <meta name="viewport" content="width=device-width, initial-scale=1" />',
    `    <title>${escapeHtml(title)}</title>`,
    "  </head>",
    "  <body>",
    body,
    "  </body>",
    "</html>",
    "",
  ].join("\n");
}

/**
 * A frame's page, before Vite's HTML transforms. The script path has no `base`: Vite adds it to the root-relative
 * URLs of the HTML it transforms.
 */
export function framePageHtml(frame: Frame): string {
  return page(frame.id, [
    `    <div id="${FRAME_MOUNT_ID}"></div>`,
    `    <script type="module" src="/@id/${FRAME_MODULE_PREFIX}${frame.id}"></script>`,
  ].join("\n"));
}

/** A screen's whole page, before Vite's HTML transforms. Its frames are mounted into the element a frame's page has. */
export function screenPageHtml(screen: string): string {
  return page(`${screen} (whole screen)`, [
    `    <div id="${FRAME_MOUNT_ID}"></div>`,
    `    <script type="module" src="/@id/${SCREEN_MODULE_PREFIX}${screen}"></script>`,
  ].join("\n"));
}

/** The page for a screen route that names no screen with frames, listing the screens there are. `base` is Vite's. */
export function screenNotFoundHtml(requested: string, screens: LayoutFile["screens"], base: string): string {
  const root = base.replace(/\/$/, "");
  const items = screens.map(({ name, frames }) =>
    `      <li><a href="${escapeHtml(`${root}${screenUrlPath(name)}`)}">${escapeHtml(name)}</a> <small>${escapeHtml(frames.join(", "))}</small></li>`);
  return page("Screen not found", [
    `    <h1>No screen named <code>${escapeHtml(requested)}</code></h1>`,
    ...(items.length > 0
      ? ["    <p>Screens in this project, each a folder of frames shown top to bottom:</p>", "    <ul>", ...items, "    </ul>"]
      : ["    <p>This project has no frames yet. A screen is a folder of frames, such as <code>src/design/landing/</code>.</p>"]),
  ].join("\n"));
}

/** The page for a frame route that names no frame, listing the ones there are. `base` is Vite's, ending in `/`. */
export function frameNotFoundHtml(requested: string, frames: readonly Frame[], base: string): string {
  const links = frames.map((frame) => {
    const href = `${base.replace(/\/$/, "")}${frame.urlPath}`;
    return `      <li><a href="${escapeHtml(href)}">${escapeHtml(frame.id)}</a> <small>${escapeHtml(frame.filePath)}</small></li>`;
  });
  const list = links.length > 0
    ? ["    <p>Frames in this project:</p>", "    <ul>", ...links, "    </ul>"]
    : ["    <p>This project has no frames yet. A frame is a file such as <code>src/design/landing/hero.frame.svelte</code>.</p>"];
  return page("Frame not found", [
    `    <h1>No frame named <code>${escapeHtml(requested)}</code></h1>`,
    ...list,
  ].join("\n"));
}
