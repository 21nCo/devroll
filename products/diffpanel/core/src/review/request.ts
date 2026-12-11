import { z } from "zod";

const MAX_REQUEST_BYTES = 2_000_000;
const MAX_ITEMS = 200;
const MAX_EXCERPT_LINES = 400;
const text = z.string().refine((value) => value.trim().length > 0, "Expected non-blank text");
const timestamp = z.iso.datetime({ offset: true });
const httpUrl = z.url({ protocol: /^https?$/ });
const line = z.number().int().positive();

const originSchema = z.strictObject({
  kind: z.enum(["orca-item", "linear-issue", "github-pr", "url"]),
  label: text,
  title: text,
  url: httpUrl,
});

const sourceSchema = z.strictObject({
  label: text,
  url: httpUrl,
  note: text.optional(),
});

const namedEntry = { id: text, title: text };

const codeEvidenceSchema = z.strictObject({
  type: z.literal("code"),
  repo: text.optional(),
  path: text,
  commit: text,
  startLine: line,
  endLine: line,
  excerpt: z.string().refine((excerpt) => {
    // A final line terminator ends the last line without starting another.
    const lines = excerpt.replace(/(?:\r\n|\r|\n)$/, "").split(/\r\n|\r|\n/, MAX_EXCERPT_LINES + 1);
    return lines.length <= MAX_EXCERPT_LINES;
  }, `Code excerpt exceeds ${MAX_EXCERPT_LINES} lines`),
  focusLines: z.array(line).optional(),
  url: httpUrl.optional(),
}).refine((code) => code.endLine >= code.startLine, {
  path: ["endLine"],
  message: "End line must be at or after start line",
});

const evidenceSchema = z.discriminatedUnion("type", [
  codeEvidenceSchema,
  z.strictObject({
    type: z.literal("diff"),
    repo: text.optional(),
    path: text,
    patch: text,
    url: httpUrl.optional(),
  }),
  sourceSchema.extend({ type: z.literal("link") }),
  z.strictObject({ type: z.literal("diagram"), kind: z.literal("sequence"), source: text }),
  z.strictObject({
    type: z.literal("issues"),
    issues: z.array(z.strictObject({
      identifier: text,
      title: text,
      url: httpUrl,
      state: text,
      team: text,
      project: text.optional(),
    })),
  }),
]);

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

const itemSchema = z.strictObject({
  ...namedEntry,
  group: text,
  summary: text,
  proposal: text.optional(),
  badges: z.array(text).optional(),
  meta: z.array(z.strictObject({ label: text, value: text })).optional(),
  evidence: z.array(evidenceSchema).optional(),
  related: z.array(sourceSchema).optional(),
  links: z.array(z.strictObject({ target: text, kind: text })).optional(),
  actions: z.array(actionSchema).min(2).max(5),
  recommended: text,
  recommendationReason: text,
  comment: z.strictObject({ requiredFor: z.array(text) }),
  basis: z.array(basisSchema),
});

const releaseSchema = z.strictObject({
  ...namedEntry,
  done: z.boolean(),
  forecast: text.nullable(),
  forecastSource: text.nullable(),
});

const visualSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("graph"),
    lanes: z.array(z.strictObject({ releaseId: text, nodes: z.array(text) })),
    externals: z.array(z.strictObject({ ...namedEntry, url: httpUrl.optional() })),
    edges: z.array(z.strictObject({ from: text, to: text, kind: text })),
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
});

export type ReviewRequest = z.infer<typeof requestShape>;
export type ReviewRequestItem = ReviewRequest["items"][number];

type RequestPath = (string | number)[];
type ReportIssue = (path: RequestPath, message: string) => void;

function checkItemActions(item: ReviewRequestItem, path: RequestPath, report: ReportIssue): void {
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
    check(groupIds, item.group, [...path, "group"], "Unknown group id");
    checkItemActions(item, path, report);
    item.links?.forEach((link, linkIndex) => {
      check(targets, link.target, [...path, "links", linkIndex, "target"], "Unknown link target");
    });
  });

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
