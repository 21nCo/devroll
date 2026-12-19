import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { inlineReportLinks, REPORT_BLOCK_TYPES, validateReviewRequest, type ReportBlock } from "../index.js";

// A standalone example report for the schema docs to link to: one invented week of an open-source repository.
const examplePath = new URL("../../../examples/reports/vite-week.json", import.meta.url);
const raw = readFileSync(examplePath, "utf8");
const example: unknown = JSON.parse(raw);

const CHART_KINDS = ["bar", "line", "stacked", "timeline", "graph"] as const;

/** Card and decision blocks point at other items, which a review with a single report item does not have. */
const CROSS_ITEM_BLOCKS = ["report", "decision"] as const;

/**
 * Names of 21n products, routines and people that a public example must not carry. Each matches at the start of a
 * word, so plurals, compounds such as 21nCo and identifiers such as iterbar_weekly count too.
 */
const PRIVATE_NAMES = [
  "21n", "devroll", "diffpanel", "iterbar", "omr", "outright", "skillplane", "stateplane", "designplane", "pager",
  "superfunctions", "nucleum", "memotron", "pointron", "rhombus", "deargather", "orca", "hermes", "linear-loop",
  "aravind", "sadhana", "thyaravind",
];

/** Every string in a decoded JSON value, keys included. */
function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (typeof value === "object" && value !== null) {
    return Object.entries(value).flatMap(([key, entry]) => [key, ...strings(entry)]);
  }
  return [];
}

function allBlocks(blocks: ReportBlock[]): ReportBlock[] {
  return blocks.flatMap((block) => block.type === "section" || block.type === "columns"
    ? [block, ...allBlocks(block.blocks)]
    : [block]);
}

function parsed() {
  const result = validateReviewRequest(example);
  if (!result.valid) throw new Error(result.errors.join("\n"));
  return result.request;
}

describe("vite-week example report", () => {
  it("is a valid review request", () => {
    expect(validateReviewRequest(example)).toMatchObject({ valid: true, errors: [] });
  });

  it("holds one report item and no bundle or decision items", () => {
    const request = parsed();
    expect(request.bundle).toBeUndefined();
    expect(request.items).toHaveLength(1);
    expect(request.items[0]!.type).toBe("report");
  });

  it("uses every block type a standalone report can hold, and each chart kind", () => {
    const item = parsed().items[0]!;
    if (item.type !== "report") throw new Error("Expected a report item");
    const blocks = allBlocks(item.report.blocks);
    const types = new Set(blocks.map((block) => block.type));
    const standalone = REPORT_BLOCK_TYPES.filter((type) => !(CROSS_ITEM_BLOCKS as readonly string[]).includes(type));
    expect([...types].sort()).toEqual([...standalone].sort());

    const kinds = new Set(blocks.flatMap((block) => block.type === "chart" ? [block.kind] : []));
    expect([...kinds].sort()).toEqual([...CHART_KINDS].sort());
  });

  it("folds a section that holds an anchor, and has a sortable, filterable table with row ids", () => {
    const item = parsed().items[0]!;
    if (item.type !== "report") throw new Error("Expected a report item");
    const blocks = allBlocks(item.report.blocks);

    const folded = blocks.filter((block) => block.type === "section" && block.collapsed);
    const anchored = folded.some((section) => section.type === "section" && allBlocks(section.blocks).some((block) =>
      ("id" in block && block.id !== undefined) ||
      (block.type === "list" && block.items.some((line) => line.id !== undefined)) ||
      (block.type === "table" && block.rows.some((row) => row.id !== undefined))));
    expect(anchored).toBe(true);

    const table = blocks.find((block) => block.type === "table" && block.filter === true &&
      block.columns.some((column) => column.sort !== undefined) &&
      block.rows.length > 1 && block.rows.every((row) => row.id !== undefined));
    expect(table).toBeDefined();
  });

  it("names no 21n product, routine or person", () => {
    // The schema id is the one required mention of the format's name.
    const { schema, ...rest } = example as { schema: string };
    expect(schema).toBe("diffpanel.review/1");
    const all = strings(rest).join("\n");
    for (const name of PRIVATE_NAMES) expect(all, name).not.toMatch(new RegExp(`(?<![a-z\\d])${name}`, "i"));
  });

  it("links only to example.com or the public Vite repository root", () => {
    // Read decoded strings, so escaped slashes cannot hide a URL. A string that is a URL is checked whole, inline
    // links by their full target, and any other scheme://, in any case, as found in the text.
    const urls = strings(example).flatMap((value) => /^[a-z][a-z\d+.-]*:\/\//i.test(value) ? [value] : [
      ...inlineReportLinks(value).flatMap((link) => link.url === undefined ? [] : [link.url]),
      ...(value.match(/[a-z][a-z\d+.-]*:\/\/[^\s()[\]]+/gi) ?? []),
    ]);
    expect(urls.length).toBeGreaterThan(0);
    for (const url of urls) {
      const parsedUrl = new URL(url);
      const exampleHost = parsedUrl.protocol === "https:" && parsedUrl.hostname === "example.com" &&
        parsedUrl.username === "" && parsedUrl.password === "";
      expect(url === "https://github.com/vitejs/vite" || exampleHost, url).toBe(true);
    }
  });

  it("stays under about 300 lines", () => {
    expect(raw.replace(/\n$/, "").split("\n").length).toBeLessThanOrEqual(300);
  });
});
