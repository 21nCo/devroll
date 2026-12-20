import { z } from "zod";

// Field schemas shared by review requests and their report blocks. Browser-safe.

const MAX_EXCERPT_LINES = 400;
export const text = z.string().refine((value) => value.trim().length > 0, "Expected non-blank text");
export const timestamp = z.iso.datetime({ offset: true });
// Check the input before z.url() trims or normalizes it. The pattern also appears in the exported schema.
export const httpUrl = z.string()
  .regex(/^[Hh][Tt][Tt][Pp][Ss]?:\/\/[\s\S]*\S$/, "Expected an http or https URL without surrounding whitespace")
  .pipe(z.url({ protocol: /^https?$/ }))
  .meta({ format: "uri" });
const line = z.number().int().positive();

export const sourceSchema = z.strictObject({
  label: text,
  url: httpUrl,
  note: text.optional(),
});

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

export const evidenceSchema = z.discriminatedUnion("type", [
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

/** A library image: `sha256:` and 64 lowercase hex digits. Also in the exported schema. */
export const imageRef = z.string().regex(/^sha256:[0-9a-f]{64}$/, "Expected an image ref: sha256: and 64 lowercase hex digits");

export const MAX_SCREENSHOT_SHOTS = 12;
export const MAX_SCREENSHOT_REFS = 40;

export const shotSchema = z.strictObject({
  id: text,
  label: text,
  viewport: z.strictObject({ width: z.number().int().positive(), height: z.number().int().positive() }),
  theme: z.enum(["light", "dark"]).optional(),
  state: text.optional(),
  /** A side that is null shows a new screen (no before) or a removed one (no after). */
  before: imageRef.nullable(),
  after: imageRef.nullable(),
}).superRefine((shot, ctx) => {
  if (shot.before === null && shot.after === null) {
    ctx.addIssue({ code: "custom", message: "A shot needs a before or an after image" });
  }
});

/** Before/after screenshots by library ref. `for.items` names the hunks the shots show. */
export const screenshotsSchema = z.strictObject({
  type: z.literal("screenshots"),
  id: text,
  title: text,
  caption: text.optional(),
  for: z.strictObject({ items: z.array(text).min(1).meta({ uniqueItems: true }) }).superRefine((target, ctx) => {
    const seen = new Set<string>();
    target.items.forEach((id, index) => {
      if (seen.has(id)) ctx.addIssue({ code: "custom", path: ["items", index], message: "Duplicate item id" });
      seen.add(id);
    });
  }),
  mode: z.enum(["side", "slider", "toggle", "onion", "diff"]).optional(),
  /** Percent of pixels that must change before a pair counts as changed. */
  threshold: z.number().min(0).max(100).optional(),
  shots: z.array(shotSchema).min(1).max(MAX_SCREENSHOT_SHOTS),
}).superRefine((block, ctx) => {
  const seen = new Set<string>();
  block.shots.forEach(({ id }, index) => {
    if (seen.has(id)) ctx.addIssue({ code: "custom", path: ["shots", index, "id"], message: "Duplicate shot id in this block" });
    seen.add(id);
  });
});

export type ScreenshotsBlock = z.infer<typeof screenshotsSchema>;

/** What a decision item may cite: the five evidence types and screenshots. */
export const itemEvidenceSchema = z.discriminatedUnion("type", [...evidenceSchema.options, screenshotsSchema]);

type Issue = (path: (string | number)[], message: string) => void;

/** Report each shot ref past the request limit, counting before and after images in order. */
export function checkScreenshotRefLimit(
  blocks: readonly { block: ScreenshotsBlock; path: (string | number)[] }[],
  issue: Issue,
): void {
  let count = 0;
  for (const { block, path } of blocks) {
    block.shots.forEach((shot, index) => {
      for (const side of ["before", "after"] as const) {
        if (shot[side] === null) continue;
        count += 1;
        if (count === MAX_SCREENSHOT_REFS + 1) {
          issue([...path, "shots", index, side], `At most ${MAX_SCREENSHOT_REFS} screenshot refs are allowed in one request or review`);
        }
      }
    });
  }
}
