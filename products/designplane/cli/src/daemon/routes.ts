import { readFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { basename, join } from "node:path";
import {
  DESIGNPLANE_SCHEMA_VERSION,
  designplaneEndpoints,
  frameIdSchema,
  layoutFileSchema,
  layoutWriteSchema,
  mergeLayoutWrite,
  projectInfoSchema,
  promoteRequestSchema,
  screenOfTileId,
  screenshotRequestSchema,
  screenUrlPath,
  selectionSchema,
  viewSettingsSchema,
  writeFrameRequestSchema,
  type DesignplaneEvent,
  type Frame,
  type LayoutFile,
  type LayoutWrite,
  type PlacesInfo,
  type ProjectConfig,
  type ProjectInfo,
  type Selection,
  type ViewSettings,
} from "@designplane/core";
import {
  changeView,
  checkProject,
  deleteFrame,
  discoverFrames,
  DesignplaneFileError,
  isDesignplaneFileError,
  normaliseLayout,
  promoteFrame,
  readFrame,
  readLayoutFile,
  readPlaces,
  readView,
  writeFrame,
  writeLayout,
} from "@designplane/core/node";
import {
  DaemonHttpError,
  decodeUtf8,
  defineRoutes,
  invalidRequest,
  mediaType,
  notFound,
  readBody,
  sendJson,
  type LocalDaemonInfo,
  type RouteModule,
} from "@devroll/local-daemon";
import { z } from "zod";
import { isPlaceId, placePicture } from "../places.js";
import { frameDiagnostics } from "./diagnostics.js";
import { screenshotInput, type ScreenshotProvider } from "./screenshots.js";

export const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024;
const MAX_VIEW_BODY_BYTES = 64 * 1024;

const originSchema = z.string().max(2048).refine((value) => {
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && url.origin === value;
  } catch {
    return false;
  }
}, "must be an http or https origin, such as http://localhost:5173");
/** A path of the dev server: one leading slash, and nothing a URL parser would read as another host, a query or a fragment. */
const basePathSchema = z.string().max(1024).regex(/^\/(?!\/)[^\\?#\s]*$/, "must be a path such as / or /app/");
const registerOriginsSchema = z.object({
  origins: z.array(originSchema).max(32),
  devServerOrigin: originSchema.optional(),
  /** The base path the dev server at `devServerOrigin` serves from; left out by a dev server that serves from `/`. */
  devServerBase: basePathSchema.optional(),
});
/** `POST /layout` takes the layout write itself or `{ layout }`; `POST /selection` takes a selection, null or `{ selection }`. */
const layoutBodySchema = z.union([layoutWriteSchema, z.object({ layout: layoutWriteSchema }).transform((body) => body.layout)]);
const selectionBodySchema = z.union([selectionSchema.nullable(), z.object({ selection: selectionSchema.nullable() }).transform((body) => body.selection)]);

/** The HTTP error for a failure while handling a request, or null for an unexpected one. */
export function toHttpError(error: unknown): DaemonHttpError | null {
  if (!isDesignplaneFileError(error)) return null;
  switch (error.code) {
    case "not_found":
      return new DaemonHttpError(404, "not_found", error.message);
    case "conflict":
    case "exists":
      return new DaemonHttpError(409, error.code, error.message);
    case "invalid_path":
      return new DaemonHttpError(400, "invalid_path", error.message);
    default:
      return invalidRequest(error.message);
  }
}

function parse<Schema extends z.ZodType>(schema: Schema, value: unknown, label: string): z.output<Schema> {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  throw invalidRequest(`Invalid ${label}${issue ? `: ${issue.path.join(".") || "body"}: ${issue.message}` : ""}`);
}

export async function readJson<Schema extends z.ZodType>(request: IncomingMessage, schema: Schema, label: string, limit = MAX_JSON_BODY_BYTES): Promise<z.output<Schema>> {
  if (mediaType(request) !== "application/json") throw invalidRequest("The request body must be application/json", 415);
  let json: unknown;
  try {
    json = JSON.parse(decodeUtf8(await readBody(request, limit), label));
  } catch (error) {
    if (error instanceof DaemonHttpError) throw error;
    throw invalidRequest(`The ${label} is not valid JSON`);
  }
  return parse(schema, json, label);
}

export interface ProjectStateOptions {
  readonly projectRoot: string;
  readonly framesDirectory: string;
  readonly config: ProjectConfig;
  readonly version: string;
  readonly publish: (event: DesignplaneEvent) => void;
  readonly screenshots: ScreenshotProvider;
  /** The user's list of plugins. Defaults to the user's own. */
  readonly pluginsFile?: string;
  /** Hears the folders that decide what the places show, each time they were read. */
  readonly watchFolders?: (folders: readonly string[]) => void;
  readonly fetch?: typeof fetch;
  /** How long a written frame waits for the dev server's verdict. */
  readonly diagnosticsWaitMs?: number;
}

/** What the daemon knows about its project between requests, and the changes it announces. */
export class ProjectState {
  devServerOrigin: string | null = null;
  /** The base path the dev server serves from (`/`, or `/app/`), as it said when it registered. */
  devServerBase = "/";
  selection: Selection | null = null;
  readonly #registered = new Set<string>();
  #framesJson = "";
  #layoutJson = "";
  #placesJson: string | null | undefined;
  #placing: Promise<PlacesInfo> = Promise.resolve({ plugins: [], brands: [], problems: [] });
  #name: string | undefined;
  #refreshing: Promise<Frame[]> = Promise.resolve([]);
  #viewing: Promise<ViewSettings> = Promise.resolve({});

  constructor(readonly options: ProjectStateOptions) {}

  /** Origins whose pages the canvas may frame and call: every registered origin and the dev server. */
  devOrigins(): string[] {
    return [...new Set([...this.#registered, ...(this.devServerOrigin ? [this.devServerOrigin] : [])])];
  }

  registerOrigins(origins: readonly string[]): void {
    for (const origin of origins) this.#registered.add(origin);
  }

  async name(): Promise<string> {
    if (this.#name === undefined) {
      try {
        const manifest = JSON.parse(await readFile(join(this.options.projectRoot, "package.json"), "utf8")) as { name?: unknown };
        this.#name = typeof manifest.name === "string" && manifest.name ? manifest.name : basename(this.options.projectRoot);
      } catch {
        this.#name = basename(this.options.projectRoot);
      }
    }
    return this.#name;
  }

  frames(): Promise<Frame[]> {
    return discoverFrames(this.options.projectRoot, this.options.framesDirectory);
  }

  async project(frames?: Frame[]): Promise<ProjectInfo> {
    const { projectRoot, framesDirectory, version } = this.options;
    const frameworks = [...new Set((frames ?? await this.frames()).map((frame) => frame.framework))].sort();
    return projectInfoSchema.parse({
      schemaVersion: DESIGNPLANE_SCHEMA_VERSION, name: await this.name(), root: projectRoot, framesDirectory,
      devServerOrigin: this.devServerOrigin, frameworks, version, agentChat: this.options.config.agentChat === true,
    });
  }

  async layout(frames?: Frame[]): Promise<LayoutFile> {
    const stored = await readLayoutFile(this.options.projectRoot, this.options.framesDirectory);
    return normaliseLayout(stored.status === "ok" ? stored.layout : null, frames ?? await this.frames(), this.options.config.widths);
  }

  /**
   * Reads the frames again and announces what changed since the last look: the frame list, and the layout that
   * follows from it. A layout file that exists is healed on disk; one that does not exist is not created.
   */
  refresh(): Promise<Frame[]> {
    const run = async (): Promise<Frame[]> => {
      const { projectRoot, framesDirectory, publish } = this.options;
      const frames = await this.frames();
      const framesJson = JSON.stringify(frames);
      if (framesJson !== this.#framesJson) {
        this.#framesJson = framesJson;
        publish({ type: "frames.changed", frames });
      }
      const stored = await readLayoutFile(projectRoot, framesDirectory);
      const layout = normaliseLayout(stored.status === "ok" ? stored.layout : null, frames, this.options.config.widths);
      const layoutJson = JSON.stringify(layout);
      if (layoutJson !== this.#layoutJson) {
        if (stored.status === "ok" && JSON.stringify(stored.layout) !== layoutJson) await writeLayout(projectRoot, framesDirectory, layout);
        const first = this.#layoutJson === "";
        this.#layoutJson = layoutJson;
        if (!first) publish({ type: "layout.changed", layout });
      }
      return frames;
    };
    // One refresh at a time: the watcher and a request may both ask.
    this.#refreshing = this.#refreshing.then(run, run);
    return this.#refreshing;
  }

  /** Reads the places again and announces them when they changed since the last look. One look at a time. */
  refreshPlaces(): Promise<PlacesInfo> {
    const run = async (): Promise<PlacesInfo> => {
      const first = this.#placesJson === undefined;
      this.#placesJson ??= null;
      const { places, folders } = await readPlaces(this.options.projectRoot, this.options.framesDirectory, this.options.pluginsFile);
      this.options.watchFolders?.(folders);
      const placesJson = JSON.stringify(places);
      if (placesJson !== this.#placesJson) {
        this.#placesJson = placesJson;
        if (!first) this.options.publish({ type: "places.changed", places });
      }
      return places;
    };
    return (this.#placing = this.#placing.then(run, run));
  }

  /** Remembers what clients were last told, so that the first refresh announces only real changes. */
  async prime(): Promise<void> {
    const frames = await this.frames();
    this.#framesJson = JSON.stringify(frames);
    this.#layoutJson = JSON.stringify(await this.layout(frames));
  }

  /**
   * Stores a layout write. A screen it names keeps its stored path unless the write gives one, or null to take it
   * away; a stored screen it does not name stays as it is. Two screens with one path are refused.
   */
  setLayout(write: LayoutWrite): Promise<LayoutFile> {
    // In one row with the refreshes, which may write the file too.
    const result = this.#refreshing.then(() => this.#storeLayout(write), () => this.#storeLayout(write));
    this.#refreshing = result.then(() => this.frames());
    this.#refreshing.catch(() => undefined);
    return result;
  }

  async #storeLayout(write: LayoutWrite): Promise<LayoutFile> {
    const { projectRoot, framesDirectory, publish } = this.options;
    const frames = await this.frames();
    const stored = await readLayoutFile(projectRoot, framesDirectory);
    if (stored.status === "invalid") throw new DesignplaneFileError("conflict", `${stored.message} Repair or delete the file, then try again: nothing was changed.`);
    const merged = parse(layoutFileSchema, mergeLayoutWrite(await this.layout(frames), write), "layout");
    const next = normaliseLayout(merged, frames, this.options.config.widths);
    await writeLayout(projectRoot, framesDirectory, next);
    this.#layoutJson = JSON.stringify(next);
    publish({ type: "layout.changed", layout: next });
    return next;
  }

  /** One change at a time, so that two tabs do not undo each other's. */
  setView(change: ViewSettings): Promise<ViewSettings> {
    const run = () => changeView(this.options.projectRoot, change);
    return (this.#viewing = this.#viewing.then(run, run));
  }

  /** The stored settings, after the changes that came before: a page that reloads sends its last ones as it goes. */
  view(): Promise<ViewSettings> {
    const run = () => readView(this.options.projectRoot);
    return this.#viewing.then(run, run);
  }
}

function frameIdOf(url: URL): string {
  return parse(frameIdSchema, url.searchParams.get("id") ?? "", "frame id");
}

/** The Designplane routes: every endpoint of `designplaneEndpoints` except the event stream, which is an upgrade. */
export function designplaneRoutes<Info extends LocalDaemonInfo>(state: ProjectState): RouteModule<Info> {
  const { projectRoot, framesDirectory, pluginsFile } = state.options;

  return defineRoutes<typeof designplaneEndpoints, Info>({
    endpoints: designplaneEndpoints,
    handlers: {
      async info({ response, headers }) {
        const project = await state.project();
        sendJson(response, 200, { ...project, project }, headers);
      },

      async registerOrigins({ request, response, headers, origins }) {
        const body = await readJson(request, registerOriginsSchema, "origins request");
        const allowed = origins.add([...body.origins, ...(body.devServerOrigin ? [body.devServerOrigin] : [])]);
        state.registerOrigins(body.origins);
        // The base belongs to the dev server that names itself: one that names no base serves from the root.
        if (body.devServerOrigin !== undefined) state.devServerBase = body.devServerBase ?? "/";
        if (body.devServerOrigin !== undefined && body.devServerOrigin !== state.devServerOrigin) {
          state.devServerOrigin = body.devServerOrigin;
          state.options.publish({ type: "project.changed", project: await state.project() });
        }
        sendJson(response, 200, { origins: allowed, project: await state.project() }, headers);
      },

      async listFrames({ response, headers }) {
        const frames = await state.refresh();
        sendJson(response, 200, { frames }, headers);
      },

      async readFrame({ response, headers, url }) {
        sendJson(response, 200, await readFrame(projectRoot, framesDirectory, frameIdOf(url)), headers);
      },

      async writeFrame({ request, response, headers }) {
        const body = await readJson(request, writeFrameRequestSchema, "frame");
        const written = await writeFrame(projectRoot, framesDirectory, body);
        await state.refresh();
        const diagnostics = await frameDiagnostics(written.frame, state.devServerOrigin, {
          base: state.devServerBase,
          ...(state.options.fetch ? { fetch: state.options.fetch } : {}),
          ...(state.options.diagnosticsWaitMs === undefined ? {} : { waitMs: state.options.diagnosticsWaitMs }),
        });
        sendJson(response, written.created ? 201 : 200, { ...written, diagnostics }, headers);
      },

      async deleteFrame({ response, headers, url }) {
        const frame = await deleteFrame(projectRoot, framesDirectory, frameIdOf(url));
        await state.refresh();
        sendJson(response, 200, { frame }, headers);
      },

      async getPlaces({ response, headers }) {
        sendJson(response, 200, { places: await state.refreshPlaces() }, headers);
      },

      async getLayout({ response, headers }) {
        const layout = await state.layout();
        sendJson(response, 200, { ...layout, layout }, headers);
      },

      async setLayout({ request, response, headers }) {
        const layout = await state.setLayout(await readJson(request, layoutBodySchema, "layout"));
        sendJson(response, 200, { ...layout, layout }, headers);
      },

      async promoteFrame({ request, response, headers }) {
        const promoted = await promoteFrame(projectRoot, framesDirectory, await readJson(request, promoteRequestSchema, "promote request"));
        const frames = await state.refresh();
        sendJson(response, 200, { ...promoted, layout: await state.layout(frames) }, headers);
      },

      async check({ response, headers }) {
        const result = await checkProject(projectRoot, framesDirectory, pluginsFile);
        sendJson(response, 200, { ...result, result }, headers);
      },

      async screenshot({ request, response, headers }) {
        const body = await readJson(request, screenshotRequestSchema, "screenshot request");
        const frames = await state.frames();
        const layout = await state.layout(frames);
        // `screen:<name>` is the whole page of a screen that has frames; its path works too, as any path does.
        const screen = screenOfTileId(body.id);
        const picture = isPlaceId(body.id) ? placePicture(await state.refreshPlaces(), body) : null;
        if (!picture && [body.theme, body.versions, body.size, body.asset, body.note].some((given) => given !== undefined)) throw invalidRequest("theme, versions, size, asset and note belong to a place or an asset of list_frames");
        const urlPath = picture?.urlPath ?? frames.find((frame) => frame.id === body.id)?.urlPath
          ?? layout.routes.find((route) => route.id === body.id)?.urlPath
          ?? (screen !== null && layout.screens.some(({ name }) => name === screen) ? screenUrlPath(screen) : undefined)
          ?? (body.id.startsWith("/") && !body.id.startsWith("//") ? body.id : undefined);
        if (urlPath === undefined) throw notFound();
        if (!state.devServerOrigin) {
          const result = { shots: [], unavailableReason: "No dev server is registered. Start the project's dev server (or run `designplane dev`) so that frames can be rendered." };
          sendJson(response, 200, { ...result, result }, headers);
          return;
        }
        const result = await state.options.screenshots.capture({
          ...screenshotInput(body, state.devServerOrigin, urlPath, picture ? [picture.exact.width] : layout.widths),
          ...(picture ? { exact: picture.exact, fullPage: true } : {}),
        });
        sendJson(response, 200, { ...result, result }, headers);
      },

      getSelection({ response, headers }) {
        sendJson(response, 200, { selection: state.selection }, headers);
      },

      async setSelection({ request, response, headers }) {
        state.selection = await readJson(request, selectionBodySchema, "selection");
        state.options.publish({ type: "selection.changed", selection: state.selection });
        sendJson(response, 200, { selection: state.selection }, headers);
      },

      async getView({ response, headers }) {
        sendJson(response, 200, { view: await state.view() }, headers);
      },

      async setView({ request, response, headers }) {
        sendJson(response, 200, { view: await state.setView(await readJson(request, viewSettingsSchema, "view settings", MAX_VIEW_BODY_BYTES)) }, headers);
      },

      shutdown({ response, headers, ready, shutdown }) {
        if (!ready()) throw new DaemonHttpError(503, "internal", "The daemon is still starting");
        sendJson(response, 202, { ok: true }, headers);
        shutdown();
      },

      // A plain GET of the event stream: the upgrade is answered before routes are consulted.
      events() {
        throw new DaemonHttpError(426, "invalid_request", "The event stream is a WebSocket", { upgrade: "websocket" });
      },
    },
  }) as RouteModule<Info>;
}
