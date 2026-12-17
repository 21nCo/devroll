import { z } from "zod";
import { pageUrlSchema, schemaVersionSchema, timestampSchema } from "./primitives.js";

/**
 * Dev controls over the daemon. A dev page (served by a dev server whose origin is registered with the daemon) says on
 * its `/events` WebSocket that it holds controls; the daemon then relays list, run and state requests from agents to
 * the newest such page and stores every run. Requests carry data only: a run names a control the page declared and
 * passes JSON input to its handler, never code.
 */

/** A control id as the page declares it: letters, digits, `.`, `_`, `:` and `-`, starting with a letter or digit. */
export const controlIdSchema = z.string().regex(
  /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/,
  "must be 1-64 letters, digits, '.', '_', ':' or '-', starting with a letter or digit",
);

/** The control kinds the daemon relays; the page may list a newer kind, which is passed through as it is. */
const controlKindSchema = z.string().min(1).max(32);

/** How a page lists one control: its definition without the handler, and its current JSON state. */
export const controlInfoSchema = z.object({
  id: controlIdSchema,
  label: z.string().max(200),
  group: z.string().max(200),
  kind: controlKindSchema,
  options: z.array(z.object({ id: z.string().max(200), label: z.string().max(200) })).max(100).optional(),
  /** A number or date control's bounds: numbers (with `step` and `unit`) or ISO dates. */
  bounds: z.object({
    min: z.union([z.number(), z.string().max(32)]).optional(),
    max: z.union([z.number(), z.string().max(32)]).optional(),
    step: z.number().optional(),
    unit: z.string().max(32).optional(),
  }).optional(),
  state: z.json(),
});

/** A named scenario from the project config, as the page lists it. */
const controlPresetSchema = z.object({ id: z.string().max(200), label: z.string().max(200) });

/** What a page answers to a list request. */
export const controlsListSchema = z.object({
  controls: z.array(controlInfoSchema).max(256),
  /** Group order from the project config; absent when the page has none. */
  groups: z.array(z.string().max(200)).max(256).optional(),
  presets: z.array(controlPresetSchema).max(256).optional(),
});

/** One control's state. */
const controlStateSchema = z.object({ id: controlIdSchema, state: z.json() });

/** What a page answers to a state request: the named control's state, or every control's. */
export const controlStatesSchema = z.object({ states: z.array(controlStateSchema).max(256) });

/** A run as the page reports it: whether the handler succeeded, its JSON result or its error message. */
export const pageControlRunSchema = z.object({
  ok: z.boolean(),
  input: z.json().optional(),
  result: z.json().optional(),
  /** The handler's error message; the daemon keeps at most 2000 characters of it. */
  error: z.string().optional(),
  /** The control's state after the run. */
  state: z.json().optional(),
});

/** A stored control run: the control, its input and result, the agent that asked for it and when. */
export const controlRunEntrySchema = z.object({
  schemaVersion: schemaVersionSchema,
  id: z.string().regex(/^cr_[a-z0-9_]{1,64}$/),
  kind: z.literal("control_run"),
  pageUrl: pageUrlSchema,
  controlId: controlIdSchema,
  input: z.json().optional(),
  ok: z.boolean(),
  result: z.json().optional(),
  error: z.string().max(2000).optional(),
  /** The control's state after the run, when the page reported it. */
  state: z.json().optional(),
  /** The agent's name from its MCP client info; `null` when it gave none. */
  agent: z.string().max(100).nullable(),
  createdAt: timestampSchema,
});

/** Page -> daemon on `/events`: this socket is a dev page with controls at `pageUrl`. */
const controlsPageHelloSchema = z.object({
  schemaVersion: schemaVersionSchema,
  type: z.literal("controls.page"),
  pageUrl: pageUrlSchema,
  /** New for each registration (each page load or navigation); requests carry it back. */
  pageId: z.string().min(1).max(64),
});

/** Daemon -> page on `/events`: list the controls, run one, or read their state. */
export const controlsRequestSchema = z.object({
  schemaVersion: schemaVersionSchema,
  type: z.literal("controls.request"),
  requestId: z.string().min(1).max(64),
  /**
   * The registration and URL the request is meant for. A page runs nothing for a request whose `pageId` is not its
   * current one: the request was made before it navigated.
   */
  pageId: z.string().min(1).max(64),
  pageUrl: pageUrlSchema,
  op: z.enum(["list", "run", "state"]),
  /** The control to run, or whose state to read; a state request without it reads every control. */
  controlId: controlIdSchema.optional(),
  /** Data for the handler of a run. */
  input: z.json().optional(),
  /** The agent asking for a run, from its MCP client info; `null` when it gave none, absent from older daemons. */
  agent: z.string().max(100).nullable().optional(),
});

/** Page -> daemon on `/events`: the answer to a {@link controlsRequestSchema request}. */
const controlsResponseSchema = z.object({
  schemaVersion: schemaVersionSchema,
  type: z.literal("controls.response"),
  requestId: z.string().min(1).max(64),
  /** The list, the run or the state, by the request's `op`; absent when `error` is set. */
  result: z.unknown().optional(),
  error: z.object({ code: z.string().max(64), message: z.string().max(2000) }).optional(),
});

/** Every message a page may send on `/events`. */
export const pageMessageSchema = z.discriminatedUnion("type", [controlsPageHelloSchema, controlsResponseSchema]);

/** Response of `GET /controls`. */
export const controlsListResponseSchema = controlsListSchema.extend({
  schemaVersion: schemaVersionSchema,
  pageUrl: pageUrlSchema,
});

/** `POST /controls/runs`: run a control the page declared. */
export const controlRunRequestSchema = z.object({
  schemaVersion: schemaVersionSchema,
  controlId: controlIdSchema,
  input: z.json().optional(),
  /** Only a page at this URL; the newest connected page when absent. */
  pageUrl: pageUrlSchema.optional(),
  /** The agent asking, from its MCP client info. */
  agent: z.string().max(100).nullable(),
});

/** Response of `POST /controls/runs`: the stored run. */
export const controlRunResponseSchema = z.object({
  schemaVersion: schemaVersionSchema,
  run: controlRunEntrySchema,
});

/** Query string of `GET /controls` and `GET /controls/state`. */
export const controlsQuerySchema = z.object({
  pageUrl: pageUrlSchema.optional(),
  controlId: controlIdSchema.optional(),
});

/** Response of `GET /controls/state`. */
export const controlStateResponseSchema = z.object({
  schemaVersion: schemaVersionSchema,
  pageUrl: pageUrlSchema,
  states: z.array(controlStateSchema).max(256),
});

/** Response of `GET /controls/runs`: the stored runs, oldest first. */
export const controlRunListResponseSchema = z.object({
  schemaVersion: schemaVersionSchema,
  runs: z.array(controlRunEntrySchema),
});

export type ControlInfo = z.infer<typeof controlInfoSchema>;
export type ControlsList = z.infer<typeof controlsListSchema>;
export type ControlState = z.infer<typeof controlStateSchema>;
export type ControlStates = z.infer<typeof controlStatesSchema>;
export type PageControlRun = z.infer<typeof pageControlRunSchema>;
export type ControlRunEntry = z.infer<typeof controlRunEntrySchema>;
export type ControlsPageHello = z.infer<typeof controlsPageHelloSchema>;
export type ControlsRequest = z.infer<typeof controlsRequestSchema>;
export type ControlsResponse = z.infer<typeof controlsResponseSchema>;
export type PageMessage = z.infer<typeof pageMessageSchema>;
export type ControlsListResponse = z.infer<typeof controlsListResponseSchema>;
export type ControlRunRequest = z.infer<typeof controlRunRequestSchema>;
export type ControlRunResponse = z.infer<typeof controlRunResponseSchema>;
export type ControlsQuery = z.infer<typeof controlsQuerySchema>;
export type ControlStateResponse = z.infer<typeof controlStateResponseSchema>;
export type ControlRunListResponse = z.infer<typeof controlRunListResponseSchema>;
