import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { REPORT_BLOCK_TYPES, validateReviewRequest, type ReportBlock } from "../index.js";

// The standalone example report the schema docs link to: one invented week of an open-source repository.
const examplePath = new URL("../../../examples/reports/vite-week.json", import.meta.url);
const raw = readFileSync(examplePath, "utf8");
const example: unknown = JSON.parse(raw);

const CHART_KINDS = ["bar", "line", "stacked", "timeline", "graph"] as const;

/** Card and decision blocks point at other items, which a review with a single report item does not have. */
const CROSS_ITEM_BLOCKS = ["report", "decision"] as const;

/** Names of 21n products, routines and people that a public example must not carry. */
const PRIVATE_NAMES = [
  "21n", "devroll", "diffpanel", "iterbar", "skillplane", "stateplane", "superfunctions", "nucleum", "memotron",
  "pointron", "rhombus", "deargather", "orca", "hermes", "routine", "aravind", "sadhana", "thyaravind",
];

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

    const table = blocks.find((block) => block.type === "table" && block.filter);
    expect(table).toBeDefined();
    if (table?.type !== "table") return;
    expect(table.columns.some((column) => column.sort !== undefined)).toBe(true);
    expect(table.rows.length).toBeGreaterThan(1);
    expect(table.rows.every((row) => row.id !== undefined)).toBe(true);
  });

  it("names no 21n product, routine or person", () => {
    // The schema id is the one required mention of the format's name.
    const { schema, ...rest } = example as { schema: string };
    expect(schema).toBe("diffpanel.review/1");
    const lower = JSON.stringify(rest).toLowerCase();
    for (const name of PRIVATE_NAMES) expect(lower, name).not.toContain(name);
  });

  it("links only to example.com or the public Vite repository root", () => {
    const urls = raw.match(/https?:\/\/[^\s"()]+/g) ?? [];
    expect(urls.length).toBeGreaterThan(0);
    for (const url of urls) {
      expect(url === "https://github.com/vitejs/vite" || new URL(url).hostname === "example.com", url).toBe(true);
    }
  });

  it("stays under about 300 lines", () => {
    expect(raw.split("\n").length).toBeLessThanOrEqual(300);
  });
});
