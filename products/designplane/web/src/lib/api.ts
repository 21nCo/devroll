/** Typed calls to the Designplane daemon. Requests go same-origin and carry the page's key. */
import {
  checkResultSchema, designplaneEndpoints, frameSchema, layoutFileSchema, layoutWriteOf, placesInfoSchema, projectInfoSchema, selectionSchema,
  type CheckResult, type Frame, type LayoutFile, type PlacesInfo, type ProjectInfo, type ScreenshotRequest, type Selection,
} from "@designplane/core";
import { z } from "zod";

export const screenshotResultSchema = z.object({
  shots: z.array(z.object({ width: z.number(), pngBase64: z.string() })),
  unavailableReason: z.string().nullable(),
});
export type ScreenshotResult = z.infer<typeof screenshotResultSchema>;

const errorBodySchema = z.object({ error: z.object({ code: z.string(), message: z.string() }) });

/** A request the daemon refused, could not be reached for, or answered in a shape the app does not know. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

export interface DesignplaneApi {
  info(): Promise<ProjectInfo>;
  frames(): Promise<Frame[]>;
  layout(): Promise<LayoutFile>;
  setLayout(layout: LayoutFile): Promise<LayoutFile>;
  /** The places of the plugins that are on, the brands, and what is wrong with either. */
  places(): Promise<PlacesInfo>;
  check(): Promise<CheckResult>;
  screenshot(request: ScreenshotRequest): Promise<ScreenshotResult>;
  selection(): Promise<Selection | null>;
  setSelection(selection: Selection | null): Promise<void>;
}

export interface ApiOptions {
  /** Empty for the page's own origin. */
  baseUrl?: string;
  /** The daemon's key, from `takePageKey`. */
  key: string;
  fetch?: typeof fetch;
}

/** One route of the daemon, such as an entry of `designplaneEndpoints`. */
export interface DaemonEndpoint {
  readonly method: string;
  readonly path: string;
}

/** Validates `body[key]`, or `body` itself when the daemon answers with the bare value. */
export function read<T>(schema: z.ZodType<T>, body: unknown, key: string, status: number): T {
  const wrapped = typeof body === "object" && body !== null && key in body;
  const first = schema.safeParse(wrapped ? (body as Record<string, unknown>)[key] : body);
  if (first.success) return first.data;
  const bare = wrapped ? schema.safeParse(body) : first;
  if (bare.success) return bare.data;
  throw new ApiError(status, "invalid_response", `The daemon's answer has no valid "${key}".`);
}

/** Calls one daemon route and returns its parsed JSON body; anything but a 2xx answer is an `ApiError`. */
export function daemonCaller(options: ApiOptions): (endpoint: DaemonEndpoint, json?: unknown) => Promise<{ status: number; body: unknown }> {
  const baseUrl = (options.baseUrl ?? "").replace(/\/+$/, "");

  return async (endpoint, json) => {
    let response: Response;
    try {
      response = await (options.fetch ?? fetch)(`${baseUrl}${endpoint.path}`, {
        method: endpoint.method,
        credentials: "omit",
        headers: { Authorization: `Bearer ${options.key}`, ...(json === undefined ? {} : { "Content-Type": "application/json" }) },
        ...(json === undefined ? {} : { body: JSON.stringify(json) }),
      });
    } catch {
      throw new ApiError(0, "unreachable", "The Designplane daemon did not answer. Is it still running?");
    }
    const body: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const described = errorBodySchema.safeParse(body);
      if (described.success) throw new ApiError(response.status, described.data.error.code, described.data.error.message);
      throw new ApiError(response.status, "http_error", `The daemon answered ${response.status}.`);
    }
    return { status: response.status, body };
  };
}

export function createApi(options: ApiOptions): DesignplaneApi {
  const call = daemonCaller(options);

  return {
    async info() {
      const { status, body } = await call(designplaneEndpoints.info);
      return read(projectInfoSchema, body, "project", status);
    },
    async frames() {
      const { status, body } = await call(designplaneEndpoints.listFrames);
      return read(z.array(frameSchema), body, "frames", status);
    },
    async layout() {
      const { status, body } = await call(designplaneEndpoints.getLayout);
      return read(layoutFileSchema, body, "layout", status);
    },
    async setLayout(layout) {
      const { status, body } = await call(designplaneEndpoints.setLayout, layoutWriteOf(layoutFileSchema.parse(layout)));
      return read(layoutFileSchema, body, "layout", status);
    },
    async places() {
      const { status, body } = await call(designplaneEndpoints.getPlaces);
      return read(placesInfoSchema, body, "places", status);
    },
    async check() {
      const { status, body } = await call(designplaneEndpoints.check);
      return read(checkResultSchema, body, "result", status);
    },
    async screenshot(request) {
      const { status, body } = await call(designplaneEndpoints.screenshot, request);
      return read(screenshotResultSchema, body, "result", status);
    },
    async selection() {
      const { status, body } = await call(designplaneEndpoints.getSelection);
      return read(selectionSchema.nullable(), body, "selection", status);
    },
    async setSelection(selection) {
      await call(designplaneEndpoints.setSelection, selection);
    },
  };
}

/** The PNG bytes of a base64 screenshot. */
export function pngBlob(base64: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return new Blob([bytes], { type: "image/png" });
}
