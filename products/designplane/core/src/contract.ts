/**
 * Designplane contract: frames, layout file, project config, daemon API, capture bridge.
 * Browser-safe (zod only). Frozen: change only together with plugin, daemon, tools and web app.
 */
import { z } from "zod";

export const DESIGNPLANE_SCHEMA_VERSION = 1;
export const DATA_DIRECTORY = ".designplane";
export const DEFAULT_FRAMES_DIRECTORY = "src/design";
export const LAYOUT_FILE_NAME = "designplane.json";
export const FRAME_FILE_PATTERN = /^(?<name>[a-z0-9][a-z0-9-]*)\.frame\.(?<ext>svelte|tsx|jsx)$/;
/** Served by the project dev server (the @designplane/vite plugin). */
export const FRAME_ROUTE_PREFIX = "/__designplane/frame/";
/** A screen's whole page: every frame of the screen, top to bottom in the layout's order. Followed by the screen name. */
export const SCREEN_ROUTE_PREFIX = "/__designplane/screen/";
/** The id of a screen's whole page in `tiles`, and what the screenshot request takes for it: `screen:<name>`. */
export const SCREEN_TILE_PREFIX = "screen:";
export const FRAMES_INDEX_ROUTE = "/__designplane/frames.json";
/** Every screen with the app path its layout entry gives it: `{ screens: [{ name, path }] }`. Read by the pages' link handling. */
export const SCREENS_INDEX_ROUTE = "/__designplane/screens.json";
export const SCREEN_PATH_MAX_LENGTH = 512;
export const PLUGIN_CONFIG_ROUTE = "/__designplane/config";
export const DEFAULT_WIDTHS = [390, 768, 1440] as const;
/** WebSocket subprotocols: [PROTOCOL, TOKEN_PROTOCOL_PREFIX + token]. */
export const WS_PROTOCOL = "designplane.v1";
export const WS_TOKEN_PROTOCOL_PREFIX = "designplane.token.";

/** `<screen>/<name>`, e.g. `landing/hero`. Derived from the path under the frames directory; a top-level frame has screen `_`. */
export const frameIdSchema = z.string().regex(/^(?:_|[a-z0-9][a-z0-9-]*)\/[a-z0-9][a-z0-9-]*$/);
/** A screen's folder name; `_` holds the frames that sit directly in the frames directory. */
export const screenNameSchema = z.string().regex(/^(?:_|[a-z0-9][a-z0-9-]*)$/);
const width = z.number().int().min(240).max(3840);

export const frameSchema = z.object({
  id: frameIdSchema,
  screen: z.string(),
  name: z.string(),
  framework: z.enum(["svelte", "react"]),
  /** Repository-relative path, forward slashes. */
  filePath: z.string(),
  /** Path on the dev server, without variant query. */
  urlPath: z.string(),
  /** Imports that will not work in a frame (e.g. `$app/state`). */
  warnings: z.array(z.string()),
});

/**
 * The path a page-like screen will have in the app, such as `/` or `/pricing`, below the dev server's `base`. A link
 * to it inside a preview leads to that screen's preview. No query, fragment or white space; `/pricing/` is `/pricing`.
 */
export const screenPathSchema = z.string().max(SCREEN_PATH_MAX_LENGTH).regex(/^\/(?!\/)[^?#\\\s]*$/, "A screen path starts with one / and has no query, fragment or space");

/** A screen path as it is compared: without its trailing slashes, `/` for the root. */
export function normaliseScreenPath(path: string): string {
  return path.replace(/\/+$/, "") || "/";
}

export const routeTileSchema = z.object({ id: z.string().regex(/^route-[a-z0-9-]{1,48}$/), title: z.string().max(80), urlPath: z.string().startsWith("/").max(1024) });

/** `designplane.json` in the frames directory. Written only by the daemon; safe to delete. */
export const layoutFileSchema = z.object({
  schemaVersion: z.literal(DESIGNPLANE_SCHEMA_VERSION),
  widths: z.array(width).min(1).max(6),
  /** Screen order, then frame order inside each. Unknown ids are dropped, missing ones appended on read. */
  screens: z.array(z.object({ name: z.string(), title: z.string().max(80).optional(), path: screenPathSchema.optional(), frames: z.array(z.string()) }))
    .superRefine((screens, context) => {
      const taken = new Map<string, string>();
      screens.forEach((screen, index) => {
        if (screen.path === undefined) return;
        const path = normaliseScreenPath(screen.path);
        const other = taken.get(path);
        if (other !== undefined && other !== screen.name) context.addIssue({ code: "custom", path: [index, "path"], message: `Screens ${other} and ${screen.name} have the same path ${path}` });
        taken.set(path, screen.name);
      });
    }),
  routes: z.array(routeTileSchema).refine((routes) => new Set(routes.map(({ id }) => id)).size === routes.length, "Two routes have the same id"),
  /** Per-tile width override, by frame id, route id or `screen:<name>` for a screen's whole page. */
  tiles: z.record(z.string(), z.object({ widths: z.array(width).min(1).max(6).optional(), hidden: z.boolean().optional() })),
});

/** `designplane.config.{ts,js,json}` at the project root. Every field optional. */
export const projectConfigSchema = z.object({
  framesDirectory: z.string().optional(),
  /** Stylesheets or modules imported before every frame, project-relative (e.g. `src/app.css`). */
  setup: z.array(z.string()).optional(),
  /** Component wrapped around every frame, project-relative. Receives the frame as children. */
  wrapper: z.string().optional(),
  /** Command that starts the dev server for `designplane dev`, e.g. `["pnpm","dev"]`. */
  devCommand: z.array(z.string()).optional(),
  widths: z.array(width).min(1).max(6).optional(),
});

export const slotStateSchema = z.object({ slot: z.string(), variants: z.array(z.string()), defaultVariant: z.string(), activeVariant: z.string(), descriptions: z.record(z.string(), z.string()).optional() });

export const diagnosticSchema = z.object({ severity: z.enum(["error", "warning"]), message: z.string(), filePath: z.string().nullable(), line: z.number().int().nullable(), column: z.number().int().nullable() });

export const projectInfoSchema = z.object({
  schemaVersion: z.literal(DESIGNPLANE_SCHEMA_VERSION),
  name: z.string(),
  root: z.string(),
  framesDirectory: z.string(),
  /** Origin of the project dev server, or null while none has registered. */
  devServerOrigin: z.string().nullable(),
  frameworks: z.array(z.enum(["svelte", "react"])),
  version: z.string(),
});

/* ---- Daemon HTTP API (GET, POST, DELETE only). The iteration routes mount under "/iteration". ---- */
export const designplaneEndpoints = Object.freeze({
  info: { method: "GET", path: "/info" },
  /**
   * Body `{ origins: string[], devServerOrigin?: string, devServerBase?: string }`. Called by the Vite plugin.
   * `devServerBase` is the base path of the dev server at `devServerOrigin` (`/app/`); without it the base is `/`.
   */
  registerOrigins: { method: "POST", path: "/origins" },
  listFrames: { method: "GET", path: "/frames" },
  /** `?id=<frameId>` → `{ frame, source }` */
  readFrame: { method: "GET", path: "/frame" },
  /** Body writeFrameRequest → `{ frame, created, diagnostics }` */
  writeFrame: { method: "POST", path: "/frame" },
  deleteFrame: { method: "DELETE", path: "/frame" },
  getLayout: { method: "GET", path: "/layout" },
  setLayout: { method: "POST", path: "/layout" },
  promoteFrame: { method: "POST", path: "/promote" },
  check: { method: "GET", path: "/check" },
  /** Body screenshotRequest (`id`: frame id, route id, `screen:<name>` or a path) → `{ shots: [{ width, pngBase64 }], unavailableReason }` */
  screenshot: { method: "POST", path: "/screenshot" },
  /** Latest pick made in any open canvas, or null. */
  getSelection: { method: "GET", path: "/selection" },
  setSelection: { method: "POST", path: "/selection" },
  getView: { method: "GET", path: "/view" },
  /** Body viewSettings, only what changed → `{ view }`, as getView */
  setView: { method: "POST", path: "/view" },
  shutdown: { method: "POST", path: "/shutdown" },
  events: { method: "GET", path: "/events" },
} as const);

export const writeFrameRequestSchema = z.object({
  id: frameIdSchema,
  framework: z.enum(["svelte", "react"]).optional(),
  source: z.string().max(1_000_000),
  /** Fail if the file's current sha256 differs (omit to overwrite; "absent" to require a new file). */
  expectedSha256: z.string().optional(),
});
export const screenshotRequestSchema = z.object({ id: z.string(), widths: z.array(width).min(1).max(6).optional(), variants: z.record(z.string(), z.string()).optional(), fullPage: z.boolean().optional() });
export const promoteRequestSchema = z.object({ id: frameIdSchema, to: z.string().min(1).max(1024), overwrite: z.boolean().optional() });
export const checkResultSchema = z.object({ ok: z.boolean(), problems: z.array(z.object({ code: z.enum(["open_variants", "frame_only_import", "frame_imported_by_app", "invalid_frame_name", "layout_invalid"]), message: z.string(), filePath: z.string().nullable() })) });

/** What the owner chose for the canvas of this project: the theme, the panel's width, and what each screen shows. */
export const viewSettingsSchema = z.strictObject({
  appearance: z.enum(["system", "light", "dark"]),
  panelWidth: z.number().int().min(320).max(640),
  pageViews: z.record(z.string().max(255), z.enum(["design", "live", "both"])),
}).partial();
export type ViewSettings = z.infer<typeof viewSettingsSchema>;

export const selectionSchema = z.object({
  tileId: z.string(),
  frameId: frameIdSchema.nullable(),
  filePath: z.string().nullable(),
  pageUrl: z.string(),
  viewportWidth: z.number().int().positive(),
  activeVariants: z.record(z.string(), z.string()),
  target: z.object({ selector: z.string(), textExcerpt: z.string(), boundingBox: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }), sourceLocation: z.object({ path: z.string(), line: z.number(), column: z.number() }).nullable() }).nullable(),
  at: z.string().datetime(),
});

export const designplaneEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("frames.changed"), frames: z.array(frameSchema) }),
  z.object({ type: z.literal("layout.changed"), layout: layoutFileSchema }),
  z.object({ type: z.literal("project.changed"), project: projectInfoSchema }),
  z.object({ type: z.literal("selection.changed"), selection: selectionSchema.nullable() }),
]);

/* ---- Capture bridge: postMessage between the canvas (parent) and a tile's page (child). ----
 * The canvas loads a tile at `<urlPath>?<variants>#dp=<nonce>&parent=<encoded canvas origin>`.
 * The child posts only to that origin and ignores messages without the nonce. Every message is
 * `{ dp: 1, nonce, ...body }`. */
export const captureChildMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ready"), slots: z.array(slotStateSchema), documentHeight: z.number(), title: z.string() }),
  z.object({ type: z.literal("resized"), documentHeight: z.number() }),
  z.object({ type: z.literal("slots"), slots: z.array(slotStateSchema) }),
  z.object({ type: z.literal("hover"), target: selectionSchema.shape.target }),
  z.object({ type: z.literal("picked"), target: selectionSchema.shape.target.unwrap(), pageUrl: z.string() }),
  z.object({ type: z.literal("pick-cancelled") }),
  /** Escape was pressed in the page and the page did not use it: the canvas takes the keyboard back. */
  z.object({ type: z.literal("escape") }),
  /** Reply to `capture`. `pngBase64` is null with a reason when the page could not be drawn. */
  z.object({ type: z.literal("captured"), requestId: z.string(), pngBase64: z.string().nullable(), reason: z.string().nullable() }),
  z.object({ type: z.literal("error"), message: z.string() }),
]);
/**
 * Posted by a frame's or a screen's page beside the child messages, in the same `{ dp: 1, nonce, ...body }` envelope:
 * a link to another screen's path was clicked. The page stays where it is; the canvas shows that screen's tile.
 */
export const screenLinkMessageSchema = z.object({ type: z.literal("navigate"), screen: screenNameSchema, path: z.string().max(2048) });
/** Limits of the input a page passes on. A message outside them is dropped, so the page keeps within them itself. */
export const PAGE_INPUT_LIMITS = Object.freeze({ x: 16_384, y: 1_000_000, delta: 10_000, path: 2048 });
const appPath = z.string().max(PAGE_INPUT_LIMITS.path).regex(/^\/(?![/\\])[^\s\p{Cc}]*$/u);
const wheelDelta = z.number().min(-PAGE_INPUT_LIMITS.delta).max(PAGE_INPUT_LIMITS.delta);
/**
 * What a tile's page leaves to the canvas around it, posted beside the child messages in the same
 * `{ dp: 1, nonce, ...body }` envelope. The page is the project's own code, not the canvas's: read a message only with
 * `readPageInput`, and only from the window and origin of the page the canvas opened.
 */
export const pageInputMessageSchema = z.discriminatedUnion("type", [
  /** The page was pressed: the canvas makes this tile the one in use. */
  z.object({ type: z.literal("press") }),
  /** A wheel or pinch step nothing on the page can use. `x` and `y` are in the page's window, the deltas in pixels. */
  z.object({
    type: z.literal("wheel"),
    x: z.number().min(0).max(PAGE_INPUT_LIMITS.x),
    y: z.number().min(0).max(PAGE_INPUT_LIMITS.y),
    deltaX: wheelDelta,
    deltaY: wheelDelta,
    zoom: z.boolean(),
  }),
  /** Space was pressed or let go while nothing on the page had the keyboard. */
  z.object({ type: z.literal("space"), held: z.boolean() }),
  /** A plain click on a link to another page of the app: its path, query and fragment, never another origin's. */
  z.object({ type: z.literal("link"), path: appPath }),
  /** The app's own router changed the URL in this document. */
  z.object({ type: z.literal("location"), path: appPath }),
  z.object({ type: z.literal("scroll"), x: z.number().min(-PAGE_INPUT_LIMITS.x).max(PAGE_INPUT_LIMITS.x), y: z.number().min(0).max(PAGE_INPUT_LIMITS.y) }),
  z.object({ type: z.literal("shortcut"), action: z.enum(["full-width", "full-view", "comment", "select"]) }),
]);
const pageEnvelopeSchema = z.object({ dp: z.literal(1), nonce: z.string().min(1) });

/**
 * The input in a message a window received; null unless it carries `nonce`, the canvas's own token for that page, and
 * every field has the right type, range and length. Only the checked fields are in the result.
 */
export function readPageInput(data: unknown, nonce: string): PageInputMessage | null {
  const envelope = pageEnvelopeSchema.safeParse(data);
  if (!envelope.success || envelope.data.nonce !== nonce) return null;
  const message = pageInputMessageSchema.safeParse(data);
  return message.success ? message.data : null;
}

export const captureParentMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hello") }),
  z.object({ type: z.literal("pick-start") }),
  z.object({ type: z.literal("pick-stop") }),
  z.object({ type: z.literal("clear-pick") }),
  /** Capture the picked element, or the element matching `selector`. */
  z.object({ type: z.literal("capture"), requestId: z.string(), selector: z.string().nullable() }),
]);

/** `landing` → `screen:landing`. */
export function screenTileId(screen: string): string {
  return `${SCREEN_TILE_PREFIX}${screen}`;
}

/** The screen a whole-page id names, or null for any other id. */
export function screenOfTileId(id: string): string | null {
  if (!id.startsWith(SCREEN_TILE_PREFIX)) return null;
  const screen = id.slice(SCREEN_TILE_PREFIX.length);
  return screenNameSchema.safeParse(screen).success ? screen : null;
}

/** Path on the dev server of a screen's whole page, without variant query. */
export function screenUrlPath(screen: string): string {
  return `${SCREEN_ROUTE_PREFIX}${screen}`;
}

export type Frame = z.infer<typeof frameSchema>;
export type RouteTile = z.infer<typeof routeTileSchema>;
export type LayoutFile = z.infer<typeof layoutFileSchema>;
export type ProjectConfig = z.infer<typeof projectConfigSchema>;
export type SlotState = z.infer<typeof slotStateSchema>;
export type Diagnostic = z.infer<typeof diagnosticSchema>;
export type ProjectInfo = z.infer<typeof projectInfoSchema>;
export type WriteFrameRequest = z.infer<typeof writeFrameRequestSchema>;
export type ScreenshotRequest = z.infer<typeof screenshotRequestSchema>;
export type PromoteRequest = z.infer<typeof promoteRequestSchema>;
export type CheckResult = z.infer<typeof checkResultSchema>;
export type Selection = z.infer<typeof selectionSchema>;
export type DesignplaneEvent = z.infer<typeof designplaneEventSchema>;
export type CaptureChildMessage = z.infer<typeof captureChildMessageSchema>;
export type CaptureParentMessage = z.infer<typeof captureParentMessageSchema>;
/** A canvas tells a full-width page to keep its native scroll and restore a visit. */
export interface FullPageViewport {
  type: "full-viewport";
  x: number;
  y: number;
  anchor: string | null;
}
export type PageInputMessage = z.infer<typeof pageInputMessageSchema>;
export type ScreenLinkMessage = z.infer<typeof screenLinkMessageSchema>;
