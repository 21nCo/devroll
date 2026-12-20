import { z } from "zod";
import { checkScreenshotRefLimit, httpUrl, itemEvidenceSchema, shotSchema, sourceSchema, text, timestamp } from "./fields.js";
import {
  bundleSchema,
  checkReportReferences,
  findTooDeepReportBlock,
  MAX_REPORT_NESTING,
  reportItemSchema,
  reportLinkSchema,
  reportLinkShapes,
  reportSchema,
} from "./report.js";

const MAX_REQUEST_BYTES = 2_000_000;
const MAX_ITEMS = 200;

const originSchema = z.strictObject({
  kind: z.enum(["orca-item", "linear-issue", "github-pr", "url"]),
  label: text,
  title: text,
  url: httpUrl,
});

const namedEntry = { id: text, title: text };

const basisSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("git"), repo: text, ref: text, commit: text }),
  z.strictObject({ kind: z.literal("linear"), issue: text, updatedAt: timestamp }),
]);

const actionSchema = z.strictObject({
  id: text,
  kind: z.enum(["accept", "reject", "later", "custom"]),
  label: text,
  outcome: text,
});

const decisionItemSchema = z.strictObject({
  ...namedEntry,
  /** Leave it out or set "decision"; report items set "report". */
  type: z.literal("decision").optional(),
  /** The report item that raised this decision. */
  fromReport: text.optional(),
  group: text,
  summary: text,
  proposal: text.optional(),
  badges: z.array(text).optional(),
  meta: z.array(z.strictObject({ label: text, value: text })).optional(),
  evidence: z.array(itemEvidenceSchema).optional(),
  related: z.array(sourceSchema).optional(),
  links: z.array(z.strictObject({ target: text, kind: text })).optional(),
  actions: z.array(actionSchema).min(2).max(5),
  recommended: text,
  recommendationReason: text,
  comment: z.strictObject({ requiredFor: z.array(text) }),
  basis: z.array(basisSchema),
});

/** A decision item (the default) or a report item, told apart by `type`. */
const itemSchema = z.discriminatedUnion("type", [decisionItemSchema, reportItemSchema]);

const releaseSchema = z.strictObject({
  ...namedEntry,
  done: z.boolean(),
  doneLine: text.optional(),
  forecast: text.nullable(),
  forecastSource: text.nullable(),
});

const visualSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("graph"),
    lanes: z.array(z.strictObject({ releaseId: text, nodes: z.array(text) })),
    externals: z.array(z.strictObject({ ...namedEntry, url: httpUrl.optional() })),
    edges: z.array(z.strictObject({ from: text, to: text, kind: text, via: text.optional() })),
  }),
  z.strictObject({
    type: z.literal("timeline"),
    entries: z.array(z.strictObject({ releaseId: text, items: z.array(text) })),
  }),
]);

const requestShape = z.strictObject({
  schema: z.literal("diffpanel.review/1"),
  reviewId: text,
  revision: z.number().int().positive(),
  title: text,
  ask: text,
  requestedBy: z.strictObject({ agent: text }),
  createdAt: timestamp,
  origin: originSchema.optional(),
  context: z.array(sourceSchema).optional(),
  groups: z.array(z.strictObject(namedEntry)),
  items: z.array(itemSchema).max(MAX_ITEMS),
  releases: z.array(releaseSchema).optional(),
  visuals: z.array(visualSchema).optional(),
  /** Present when the review's report items form one linked set. */
  bundle: bundleSchema.optional(),
});

export type ReviewRequest = z.infer<typeof requestShape>;
export type ReviewRequestItem = ReviewRequest["items"][number];
export type ReviewDecisionItem = Extract<ReviewRequestItem, { actions: unknown }>;

/** Whether an item asks for a decision. Report items are read-only and never open or decided. */
export function isDecisionItem(item: ReviewRequestItem): item is ReviewDecisionItem {
  return item.type !== "report";
}

type RequestPath = (string | number)[];
type ReportIssue = (path: RequestPath, message: string) => void;

function checkItemActions(item: ReviewDecisionItem, path: RequestPath, report: ReportIssue): void {
  const actionIds = new Set<string>();
  item.actions.forEach(({ id }, index) => {
    if (actionIds.has(id)) report([...path, "actions", index, "id"], "Duplicate action id");
    actionIds.add(id);
  });
  if (!actionIds.has(item.recommended)) report([...path, "recommended"], "Unknown action id");
  item.comment.requiredFor.forEach((id, index) => {
    if (!actionIds.has(id)) report([...path, "comment", "requiredFor", index], "Unknown action id");
  });
}

function checkReferences(request: ReviewRequest, report: ReportIssue): void {
  const declaredIds = new Set<string>();
  const register = ({ id }: { id: string }, path: RequestPath): void => {
    if (declaredIds.has(id)) report([...path, "id"], "Duplicate id in this review");
    declaredIds.add(id);
  };
  request.groups.forEach((group, index) => register(group, ["groups", index]));
  request.items.forEach((item, index) => register(item, ["items", index]));
  request.releases?.forEach((release, index) => register(release, ["releases", index]));

  const groupIds = new Set(request.groups.map(({ id }) => id));
  const itemIds = new Set(request.items.map(({ id }) => id));
  const releaseIds = new Set(request.releases?.map(({ id }) => id));
  const targets = new Set([...itemIds, ...releaseIds]);
  request.visuals?.forEach((visual, visualIndex) => {
    if (visual.type === "graph") {
      visual.externals.forEach((external, index) => {
        register(external, ["visuals", visualIndex, "externals", index]);
        targets.add(external.id);
      });
    }
  });

  const check = (ids: Set<string>, id: string, path: RequestPath, message: string): void => {
    if (!ids.has(id)) report(path, message);
  };
  request.items.forEach((item, index) => {
    const path = ["items", index];
    if (item.group !== undefined) check(groupIds, item.group, [...path, "group"], "Unknown group id");
    if (!isDecisionItem(item)) return;
    checkItemActions(item, path, report);
    item.links?.forEach((link, linkIndex) => {
      check(targets, link.target, [...path, "links", linkIndex, "target"], "Unknown link target");
    });
  });

  checkReportReferences(request.items, request.bundle, report);

  checkScreenshotRefLimit(request.items.flatMap((item, itemIndex) => !isDecisionItem(item) ? [] :
    (item.evidence ?? []).flatMap((entry, entryIndex) => entry.type !== "screenshots" ? [] :
      [{ block: entry, path: ["items", itemIndex, "evidence", entryIndex] }])), report);

  request.visuals?.forEach((visual, index) => {
    const path = ["visuals", index];
    if (visual.type === "graph") {
      visual.lanes.forEach((lane, laneIndex) => {
        const lanePath = [...path, "lanes", laneIndex];
        check(releaseIds, lane.releaseId, [...lanePath, "releaseId"], "Unknown release id");
        lane.nodes.forEach((id, nodeIndex) => {
          check(targets, id, [...lanePath, "nodes", nodeIndex], "Unknown graph node");
        });
      });
      visual.edges.forEach((edge, edgeIndex) => {
        const edgePath = [...path, "edges", edgeIndex];
        check(targets, edge.from, [...edgePath, "from"], "Unknown graph edge endpoint");
        check(targets, edge.to, [...edgePath, "to"], "Unknown graph edge endpoint");
      });
    } else {
      visual.entries.forEach((entry, entryIndex) => {
        const entryPath = [...path, "entries", entryIndex];
        check(releaseIds, entry.releaseId, [...entryPath, "releaseId"], "Unknown release id");
        entry.items.forEach((id, itemIndex) => {
          check(itemIds, id, [...entryPath, "items", itemIndex], "Unknown item id");
        });
      });
    }
  });
}

const encoder = new TextEncoder();

/** Validate a decoded JSON request. Measure the request limit on compact UTF-8 JSON. */
export const reviewRequestSchema = z.preprocess((input, ctx) => {
  // Bound report nesting first: neither serialization nor the recursive block parser should see a deeper request.
  const deep = findTooDeepReportBlock(input);
  if (deep) {
    ctx.addIssue({ code: "custom", path: deep, message: `Sections and columns nest at most ${MAX_REPORT_NESTING} deep` });
    return z.NEVER;
  }
  try {
    const json = JSON.stringify(input);
    if (json !== undefined &&
        (json.length > MAX_REQUEST_BYTES || encoder.encode(json).byteLength > MAX_REQUEST_BYTES)) {
      ctx.addIssue({ code: "custom", message: "Request exceeds 2 MB of UTF-8 JSON" });
      return z.NEVER;
    }
  } catch {
    ctx.addIssue({ code: "custom", message: "Request must be JSON serializable" });
    return z.NEVER;
  }
  // Apply the item cap before parsing each element of an untrusted array.
  if (typeof input === "object" && input !== null && "items" in input &&
      Array.isArray(input.items) && input.items.length > MAX_ITEMS) {
    ctx.addIssue({ code: "custom", path: ["items"], message: `Request exceeds ${MAX_ITEMS} items` });
    return z.NEVER;
  }
  return input;
}, requestShape.superRefine((request, ctx) => {
  checkReferences(request, (path, message) => ctx.addIssue({ code: "custom", path, message }));
}));

let jsonSchema: Record<string, unknown> | undefined;

/** Express what JSON Schema cannot read from the validator's refinements. */
function jsonSchemaOverride({ zodSchema, jsonSchema: node }: { zodSchema: unknown; jsonSchema: Record<string, unknown> }): void {
  // A link's refinement (to or url, at only with to) has no JSON Schema form of its own; state it as two shapes.
  if (zodSchema === reportLinkSchema) {
    const shapes: Record<string, unknown> = z.toJSONSchema(reportLinkShapes, {
      io: "input", target: "draft-2020-12", override: jsonSchemaOverride,
    });
    delete shapes.$schema;
    for (const key of Object.keys(node)) delete node[key];
    Object.assign(node, shapes);
  }
  // A shot needs a before or an after image; the validator's refinement has no JSON Schema form of its own.
  if (zodSchema === shotSchema) {
    node.not = { type: "object", properties: { before: { type: "null" }, after: { type: "null" } }, required: ["before", "after"] };
  }
  // A report's instance date needs its series; the validator's refinement has no JSON Schema form of its own.
  if (zodSchema === reportSchema) node.dependentRequired = { instanceDate: ["series"] };
}

/**
 * JSON Schema (draft 2020-12) of a `diffpanel.review/1` request, generated from the validator. It covers the shape;
 * cross-references, size limits and nesting depth are checked only by validateReviewRequest.
 */
export function reviewRequestJsonSchema(): Record<string, unknown> {
  jsonSchema ??= z.toJSONSchema(reviewRequestSchema, {
    io: "input",
    target: "draft-2020-12",
    override: jsonSchemaOverride,
  }) as Record<string, unknown>;
  return structuredClone(jsonSchema);
}

function jsonPath(path: readonly PropertyKey[]): string {
  return path.reduce<string>((result, part) => {
    if (typeof part === "number") return `${result}[${part}]`;
    const name = String(part);
    return /^[a-z_$][\w$]*$/i.test(name) ? `${result}.${name}` : `${result}[${JSON.stringify(name)}]`;
  }, "$");
}

export type ReviewRequestValidation =
  | { valid: true; request: ReviewRequest; errors: [] }
  | { valid: false; errors: string[] };

/** Return the parsed request or diagnostics with JSON paths to the offending fields. */
export function validateReviewRequest(input: unknown): ReviewRequestValidation {
  const result = reviewRequestSchema.safeParse(input);
  if (result.success) return { valid: true, request: result.data, errors: [] };
  const errors = result.error.issues.flatMap((issue) => issue.code === "unrecognized_keys"
    ? issue.keys.map((key) => `${jsonPath([...issue.path, key])}: Unknown field`)
    : [`${jsonPath(issue.path)}: ${issue.message}`]);
  return { valid: false, errors };
}

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue | undefined };

function canonicalJson(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  // Compare UTF-16 code units so the snapshot is independent of the runtime locale.
  const keys = Object.keys(value).sort((left, right) => {
    if (left === right) return 0;
    return left < right ? -1 : 1;
  });
  const properties = keys.flatMap((key) => {
    const property = value[key];
    return property === undefined ? [] : [`${JSON.stringify(key)}:${canonicalJson(property)}`];
  });
  return `{${properties.join(",")}}`;
}

/** Canonical JSON for a validated request or item. Object keys sort lexically and arrays retain their order. */
export function canonicalReviewJson(value: ReviewRequest | ReviewRequestItem): string {
  return canonicalJson(value);
}

/** Lowercase SHA-256 hex digest of a validated request's canonical UTF-8 JSON. */
export async function hashReviewSnapshot(request: ReviewRequest): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", encoder.encode(canonicalReviewJson(request)));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
