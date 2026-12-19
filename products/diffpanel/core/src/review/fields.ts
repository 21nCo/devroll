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
