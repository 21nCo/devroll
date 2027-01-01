import { join } from "node:path";
import {
  DATA_DIRECTORY,
  designplaneEndpoints,
  frameIdSchema,
  layoutFileSchema,
  layoutWriteScreenSchema,
  routeTileSchema,
  screenTileId,
  screenUrlPath,
  type CheckResult,
  type Diagnostic,
  type Frame,
  type LayoutFile,
  type LayoutWrite,
  type PlacesInfo,
  type ProjectInfo,
  type Selection,
} from "@designplane/core";
import { listKnownProjects, type ListKnownProjectsOptions } from "@designplane/core/node";
import { createToolHost, defineTool, type ToolHost, type ToolSet } from "@devroll/tools";
import { structuredResult } from "@mcpfn/core";
import { z } from "zod";
import { createDaemonClient, type DaemonClient, type DaemonRequestOptions } from "./daemon-client.js";
import { packageVersion } from "./paths.js";
import { listPlaces } from "./places.js";
import { threadTools } from "./thread-tools.js";

/** What every MCP client receives at initialize, with or without the skill. */
export const DESIGNPLANE_MCP_INSTRUCTIONS = `Designplane is a canvas of live frames for this project. A frame is a real component file, <framesDirectory>/<screen>/<name>.frame.svelte or .frame.tsx, rendered by the project's own dev server, so it uses the project's components, styles and tokens. The user watches the canvas; a saved frame appears there by hot reload.
Build a screen with few calls: list_frames once, then write_frame with the whole file. write_frame returns compile diagnostics and a 1440 px screenshot in the same call: read both before you go on. Check 390 and 768 with screenshot_frame before you call a screen done; id screen:<name> shows the whole screen, its frames stacked in the layout's order (set_layout reorders). set_layout gives screens app paths (pricing → /pricing); preview links follow them.
Frames are presentational: no $app/* imports, load data or server code. Offer alternatives as an Iterbar <Variants> slot with two or three options inside the frame; "check" fails while a slot has more than one.
The user talks to you in threads pinned on elements: wait_for_thread, claim_thread, get_thread, change the code, reply, set_status.
promote_frame moves a finished frame into the app. Tools fail with daemon_unavailable when the daemon is not running: ask the user to run "designplane dev".`;

const SCREENSHOT_TIMEOUT_MS = 120_000;
const RETURNED_WIDTH = 1440;

const frameId = frameIdSchema.describe("Frame id, <screen>/<name>, for example landing/hero. A frame directly in the frames directory has the screen \"_\".");
const widths = z.array(z.number().int().min(240).max(3840)).min(1).max(6);

type Endpoint = keyof typeof designplaneEndpoints;
interface Shots {
  readonly shots: { width: number; pngBase64: string }[];
  readonly unavailableReason: string | null;
}

export interface DesignplaneToolsOptions {
  readonly client: DaemonClient;
  /** The project the tools work on, marked in `list_projects`. It is asked for when the tool runs. */
  readonly currentRoot?: () => string | null;
  /** Where `list_projects` reads from; defaults to the user's registry. */
  readonly projects?: Omit<ListKnownProjectsOptions, "currentRoot">;
}

/** The Designplane tools. Each one is a call to the project's daemon, so the daemon stays the only writer. */
export function designplaneTools<TContext = undefined>({ client, currentRoot, projects }: DesignplaneToolsOptions): ToolSet<TContext> {
  const call = <T>(endpoint: Endpoint, options?: DaemonRequestOptions): Promise<T> =>
    client.request(designplaneEndpoints[endpoint].method, designplaneEndpoints[endpoint].path, options) as Promise<T>;
  const project = () => call<ProjectInfo>("info");
  const frameUrl = (info: ProjectInfo, frame: Pick<Frame, "urlPath">) => (info.devServerOrigin ? `${info.devServerOrigin}${frame.urlPath}` : null);
  const images = (shots: Shots["shots"]) => shots.map((shot) => ({ type: "image" as const, data: shot.pngBase64, mimeType: "image/png" }));
  const withImages = (structured: Record<string, unknown>, shots: Shots["shots"]) =>
    structuredResult(structured, [{ type: "text", text: JSON.stringify(structured, null, 2) }, ...images(shots)]);

  return {
    name: "designplane",
    tools: [
      defineTool({
        name: "list_frames",
        description: "List every frame of the project with its file path and url, plus the canvas layout (widths, screens in order, route tiles). Each screen has a whole-page url that shows its frames top to bottom in the layout's order. A screen's path, when it has one, is the app path it stands for: links to it in a preview lead to that screen. Call it once at the start to learn the frames directory and what exists. Variants slots are not listed here: read the frame to see them. When the user has places on, it also gives the asset types with their exact sizes, the places, and in assets each picture of the project's brands with its versions, every place it can be seen in (shows) and those the viewer lists for it (viewer); placeProblems says what is wrong with them. Show one with screenshot_frame. The brands and their pictures are in assetsFile, which you edit as a file.",
        input: z.object({}),
        annotations: { readOnlyHint: true },
        async handler() {
          const [info, { frames }, layout, { places }] = await Promise.all([
            project(), call<{ frames: Frame[] }>("listFrames"), call<LayoutFile>("getLayout"),
            // An assets.json that cannot be read hides no frame.
            call<{ places: PlacesInfo }>("getPlaces").catch((error: unknown) => ({ places: { plugins: [], brands: [], problems: [{ plugin: null, message: (error as Error).message }] } })),
          ]);
          return structuredResult({
            framesDirectory: info.framesDirectory,
            devServerOrigin: info.devServerOrigin,
            frames: frames.map((frame) => ({ ...frame, url: frameUrl(info, frame) })),
            layout: {
              widths: layout.widths,
              screens: layout.screens.map((screen) => ({ ...screen, path: screen.path ?? null, id: screenTileId(screen.name), url: frameUrl(info, { urlPath: screenUrlPath(screen.name) }) })),
              routes: layout.routes,
            },
            ...listPlaces(places, info.framesDirectory),
          });
        },
      }),
      defineTool({
        name: "list_projects",
        description: "List every Designplane project on this machine: name, folder (root), whether its daemon runs, the address its canvas listens on while it runs, and frame and screen counts. Use it to find where designs live, or to tell the user which project to open: they open its canvas with `designplane dev --open` in its folder. The other tools work on the current project only (current: true); to work on another one, run its own designplane MCP server with --project <root>. It needs no running daemon.",
        input: z.object({}),
        annotations: { readOnlyHint: true },
        async handler() {
          let root: string | null = null;
          try {
            root = currentRoot?.() ?? null;
          } catch {
            // No project folder to mark: the list is the same.
          }
          return structuredResult({ projects: await listKnownProjects({ ...projects, currentRoot: root }) });
        },
      }),
      defineTool({
        name: "read_frame",
        description: "Read a frame's source. Returns { frame, source, sha256 }; pass sha256 as expectedSha256 to write_frame so you never overwrite a change you have not seen.",
        input: z.object({ id: frameId }),
        annotations: { readOnlyHint: true },
        async handler(args) {
          return structuredResult(await call<Record<string, unknown>>("readFrame", { query: { id: args.id } }));
        },
      }),
      defineTool({
        name: "write_frame",
        description: "Create or replace a frame with the whole file's source. Returns diagnostics (compile errors from the dev server, imports that cannot work in a frame), the frame's url and, unless screenshot is false, a 1440 px wide image of the result. Fix every error diagnostic before going on.",
        input: z.object({
          id: frameId,
          source: z.string().min(1).max(1_000_000).describe("The complete component file."),
          framework: z.enum(["svelte", "react"]).optional().describe("Only needed for a new frame when it cannot be told from the source."),
          expectedSha256: z.string().optional().describe("The sha256 from read_frame, or \"absent\" to require a new frame. Omit to overwrite."),
          screenshot: z.boolean().optional().describe("false skips the image, for a quick intermediate save."),
        }),
        async handler({ screenshot, ...request }) {
          const written = await call<{ frame: Frame; created: boolean; sha256: string; diagnostics: Diagnostic[] }>("writeFrame", { json: request });
          const info = await project();
          const result: Record<string, unknown> = { ...written, url: frameUrl(info, written.frame) };
          if (screenshot === false) return structuredResult(result);
          const shots = await call<Shots>("screenshot", { json: { id: written.frame.id, widths: [RETURNED_WIDTH] }, timeoutMs: SCREENSHOT_TIMEOUT_MS });
          if (shots.unavailableReason) result.screenshotUnavailable = shots.unavailableReason;
          return withImages(result, shots.shots);
        },
      }),
      defineTool({
        name: "delete_frame",
        description: "Delete a frame file. Use it to remove a rejected draft; to move a finished frame into the app use promote_frame. Returns the deleted frame.",
        input: z.object({ id: frameId }),
        annotations: { destructiveHint: true },
        async handler(args) {
          return structuredResult(await call<Record<string, unknown>>("deleteFrame", { query: { id: args.id } }));
        },
      }),
      defineTool({
        name: "screenshot_frame",
        description: "Render a frame (or a whole screen as screen:<name>, a route tile id, or an app path starting with \"/\") in headless Chromium and return one image per width. A place or an asset of list_frames gives one image at its own size instead: a place as the window with the brand's pictures in it, an asset at exactly the size of its type. Use it to check 390 and 768 after write_frame showed 1440, or to see a variant. screen:<name> shows every frame of the screen as one page, top to bottom in the layout's frame order (reorder with set_layout): check the whole page with it in one call. When no browser is installed it returns unavailableReason with the install command.",
        input: z.object({
          id: z.string().min(1).max(1024).describe("Frame id, screen:<name> for a whole screen (for example screen:landing), route tile id, an app path such as /pricing, or the id of a place (place:<plugin>/<place>/<brand>) or of an asset (asset:<plugin>/<type>/<brand>) from list_frames."),
          widths: widths.optional().describe("CSS pixel widths. Default: the layout's widths (390, 768, 1440)."),
          variants: z.record(z.string(), z.string()).optional().describe("Variant to show per slot, for example { \"hero\": \"bold\" }."),
          fullPage: z.boolean().optional().describe("false captures only the first 900 px. Default true."),
          theme: z.enum(["light", "dark"]).optional().describe("Place or asset: its colours. Default light."),
          size: z.enum(["whole", "close"]).optional().describe("Place: the whole window (default) or its close-up."),
          asset: z.string().optional().describe("Place: the asset type that is looked at, one that lists this place in shows. Default: the first the brand has."),
          versions: z.record(z.string(), z.string()).optional().describe("Place or asset: the version to show per asset type, for example { \"<type>\": \"<version name>\" }. Default: the first."),
        }),
        annotations: { readOnlyHint: true },
        async handler(args) {
          const shots = await call<Shots>("screenshot", { json: args, timeoutMs: SCREENSHOT_TIMEOUT_MS });
          return withImages({ id: args.id, widths: shots.shots.map((shot) => shot.width), unavailableReason: shots.unavailableReason }, shots.shots);
        },
      }),
      defineTool({
        name: "get_selection",
        description: "What the user last picked on the canvas: the tile, frame file, element selector, text, source location and active variants. Use it when the user says \"this\" or \"here\". It needs an open canvas tab; selection is null when nothing is picked.",
        input: z.object({}),
        annotations: { readOnlyHint: true },
        async handler() {
          const { selection } = await call<{ selection: Selection | null }>("getSelection");
          return structuredResult({
            selection,
            ...(selection ? {} : { note: "Nothing is selected. The user picks an element in an open canvas tab; ask them to pick one, or work from the frame id." }),
          });
        },
      }),
      defineTool({
        name: "set_layout",
        description: "Change the canvas layout: default widths, the order of screens and of frames inside them (which is also the top-to-bottom order of a screen's whole page), the path of each screen, route tiles (real app pages shown beside frames), and per-tile widths or hidden state. Give each page-like screen the path it will have in the app, e.g. landing → /, pricing → /pricing, so links between screens work in previews; two screens cannot share a path. Give only the parts to change: a screen you leave out stays as it is, after the ones you send, and a screen you send without a path keeps the path it has. Send path: null to take a screen's path away. Frames that do not exist are dropped and new ones are appended. Returns the layout as stored.",
        input: z.object({
          widths: widths.optional(),
          screens: z.array(layoutWriteScreenSchema).optional().describe("Screens in order, each with its frame ids in order and, for a screen that is a page, its path in the app: { name, title?, path?, frames }. A path starts with / and has no query or fragment. Leave path out to keep the screen's path, give a new one to replace it, or null to remove it. A screen left out keeps its path, title and frame order."),
          routes: z.array(routeTileSchema).optional().describe("Route tiles: { id: \"route-<slug>\", title, urlPath }."),
          tiles: layoutFileSchema.shape.tiles.optional().describe("Per tile id (frame id, route id, or screen:<name> for a whole-screen row): { widths?, hidden? }."),
        }),
        annotations: { idempotentHint: true },
        async handler(args) {
          const current = layoutFileSchema.parse(await call<LayoutFile>("getLayout"));
          const next: LayoutWrite = {
            ...current,
            ...(args.widths ? { widths: args.widths } : {}),
            ...(args.screens ? { screens: args.screens } : {}),
            ...(args.routes ? { routes: args.routes } : {}),
            ...(args.tiles ? { tiles: { ...current.tiles, ...args.tiles } } : {}),
          };
          return structuredResult({ layout: layoutFileSchema.parse(await call<LayoutFile>("setLayout", { json: next })) });
        },
      }),
      defineTool({
        name: "promote_frame",
        description: "Move a finished frame out of the frames directory to a real component or route file, rewriting its relative imports. It does not wire the file into the app: after it returns, import the promoted component where it belongs. Refuses to replace an existing file unless overwrite is true. Returns { from, to, rewrittenImports }.",
        input: z.object({
          id: frameId,
          to: z.string().min(1).max(1024).describe("Project-relative target, for example src/lib/components/Hero.svelte. End with \"/\" to keep the frame's name."),
          overwrite: z.boolean().optional(),
        }),
        annotations: { destructiveHint: true },
        async handler(args) {
          // The layout that comes back is the canvas's concern; undefined fields are left out of the result.
          return structuredResult({ ...(await call<Record<string, unknown>>("promoteFrame", { json: args })), layout: undefined });
        },
      }),
      defineTool({
        name: "check",
        description: "Check that the project is ready to hand off: no Variants slot with more than one variant, no app file importing from the frames directory, no frame importing what cannot work in a frame, valid frame names and layout, and, while places are enabled, a valid assets.json and every asset with an existing picture, a known type and the size of that type. Returns { ok, problems }. Run it before you say the work is done.",
        input: z.object({}),
        annotations: { readOnlyHint: true },
        async handler() {
          return structuredResult((await call<{ result: CheckResult }>("check")).result);
        },
      }),
    ],
  };
}

/** The daemon client of a project: it finds the daemon through `.designplane/daemon.json` on every call. */
export function designplaneDaemonClient(projectRoot: string): DaemonClient {
  return createDaemonClient({
    projectRoot,
    dataDirectory: join(projectRoot, DATA_DIRECTORY),
    productName: "Designplane",
    startHint: "Ask the user to run `designplane dev` in the project (or to start its dev server), then call the tool again.",
  });
}

/** One registry with the Designplane tools and the shared thread tools, for MCP and for the command line. */
export function createDesignplaneToolHost(
  projectRoot: string,
  client: DaemonClient = designplaneDaemonClient(projectRoot),
  options: Omit<DesignplaneToolsOptions, "client"> = {},
): ToolHost<undefined> {
  return createToolHost<undefined>({
    info: { name: "designplane", version: packageVersion(), instructions: DESIGNPLANE_MCP_INSTRUCTIONS },
    toolSets: [designplaneTools({ client, currentRoot: () => projectRoot || null, ...options }), threadTools({ client, defaultAgentName: "External agent" })],
    context: () => undefined,
  });
}
