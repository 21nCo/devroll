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

type ReportString = { text: string; path: string; urlField?: boolean };

/** Every string in a decoded JSON value, keys included. */
function reportStrings(value: unknown, path = "$", urlField = false): ReportString[] {
  if (typeof value === "string") return [{ text: value, path, urlField }];
  if (Array.isArray(value)) return value.flatMap((entry, index) => reportStrings(entry, `${path}[${index}]`));
  if (typeof value === "object" && value !== null) {
    return Object.entries(value).flatMap(([key, entry]) => {
      const entryPath = `${path}[${JSON.stringify(key)}]`;
      return [{ text: key, path: `${entryPath} (key)` }, ...reportStrings(entry, entryPath, key === "url")];
    });
  }
  return [];
}

function strings(value: unknown): string[] {
  return reportStrings(value).map(({ text }) => text);
}

function trimUrlWhitespace(text: string): string {
  // URL parsing trims leading and trailing ASCII controls and space.
  let start = 0;
  let end = text.length;
  while (start < end && text.charCodeAt(start) <= 0x20) start += 1;
  while (end > start && text.charCodeAt(end - 1) <= 0x20) end -= 1;
  return text.slice(start, end);
}

function reportUrls(value: unknown): { url: string; path: string }[] {
  return reportStrings(value).flatMap(({ text, path, urlField }) => {
    const urls = new Set<string>();
    for (const link of inlineReportLinks(text)) {
      if (link.url !== undefined) urls.add(link.url);
    }
    // A scheme after a line break or tab can start a separate prose URL.
    const segments = urlField ? [text] : text.split(/[\t\r\n]\s*(?=[a-z][a-z\d+.-]*:\/\/)/i);
    for (const segment of segments) {
      const trimmed = trimUrlWhitespace(segment);
      const target = segments.length === 1 ? segment : trimmed;
      const normalized = trimmed.replace(/[\t\r\n]/g, "");
      const startsWithUrl = /^[a-z][a-z\d+.-]*:\/\//i.test(normalized);
      const endTrimmed = normalized.trimEnd();
      // Unicode whitespace can belong to a valid URL path.
      const checkWhole = urlField ||
        (startsWithUrl && !/\s/.test(endTrimmed) && (endTrimmed === normalized || URL.canParse(target)));
      if (checkWhole) urls.add(target);
      // The full target covers the opening scheme. Keep scanning for any nested schemes.
      const bareText = checkWhole && startsWithUrl ? target.slice(target.indexOf(":") + 1) : target;
      for (const { 0: scheme, index } of bareText.matchAll(/[a-z][a-z\d+.-]*:\/\/[\t\r\n]*/gi)) {
        const bareTarget = bareText.slice(index + scheme.length).match(/^(?:\[[a-f\d:.]+\]|[^\s()[\]])+/i)?.[0];
        if (bareTarget !== undefined) urls.add(scheme + bareTarget);
      }
    }
    return [...urls].map((url) => ({ url, path }));
  });
}

function isAllowedUrl(url: string): boolean {
  const parsedUrl = URL.parse(url);
  return url === "https://github.com/vitejs/vite" || (parsedUrl !== null &&
    parsedUrl.protocol === "https:" && parsedUrl.hostname === "example.com" &&
    parsedUrl.username === "" && parsedUrl.password === "");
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
    // Read decoded strings, so escaped slashes cannot hide a URL.
    const urls = reportUrls(example);
    expect(urls.length).toBeGreaterThan(0);
    for (const { url, path } of urls) {
      expect(isAllowedUrl(url), `${path}: ${url}`).toBe(true);
    }
  });

  it("orders the largest merged PRs by lines changed", () => {
    const item = parsed().items[0]!;
    if (item.type !== "report") throw new Error("Expected a report item");
    const table = allBlocks(item.report.blocks).filter((block) => block.type === "table")
      .find((block) => block.id === "merged");
    expect(table?.rows.map((row) => row.sort?.[2])).toEqual([600, 425, 420, 48]);
  });

  it("stays under about 300 lines", () => {
    expect(raw.replace(/\n$/, "").split("\n").length).toBeLessThanOrEqual(300);
  });
});

describe("vite-week URL check", () => {
  it.each([
    {
      name: "a second bare URL after a leading URL",
      value: { text: "https://example.com/x then HTTPS://outside.example.org/y" },
      rejected: { url: "HTTPS://outside.example.org/y", path: '$["text"]' },
    },
    {
      name: "a full inline target after a leading URL",
      value: { text: "https://example.com/x then [label](https://github.com/vitejs/vite(extra))" },
      rejected: { url: "https://github.com/vitejs/vite(extra)", path: '$["text"]' },
    },
    {
      name: "a full structured URL with leading whitespace",
      value: { rows: [{ link: { url: " https://github.com/vitejs/vite(extra)" } }] },
      rejected: { url: " https://github.com/vitejs/vite(extra)", path: '$["rows"][0]["link"]["url"]' },
    },
    {
      name: "a full standalone URL with trailing whitespace",
      value: { text: "https://github.com/vitejs/vite(extra) " },
      rejected: { url: "https://github.com/vitejs/vite(extra) ", path: '$["text"]' },
    },
    {
      name: "a complete target before a line-separated URL",
      value: { text: "https://github.com/vitejs/vite(extra)\n  https://example.com/help" },
      rejected: { url: "https://github.com/vitejs/vite(extra)", path: '$["text"]' },
    },
    {
      name: "a nonbreaking space in the path of a standalone URL",
      value: { text: "https://github.com/vitejs/vite\u00a0" },
      rejected: { url: "https://github.com/vitejs/vite\u00a0", path: '$["text"]' },
    },
    {
      name: "line separators inside a structured URL",
      value: { url: "https://example.com\nhttps://example.com" },
      rejected: { url: "https://example.com\nhttps://example.com", path: '$["url"]' },
    },
    {
      name: "a standalone URL containing a JSON-escaped newline",
      value: JSON.parse('{"text":"https://\\noutside.example.org/y"}') as unknown,
      rejected: { url: "https://\noutside.example.org/y", path: '$["text"]' },
    },
    {
      name: "a bare URL immediately after a numbered prefix",
      value: { text: "1.https://outside.example.org/y" },
      rejected: { url: "https://outside.example.org/y", path: '$["text"]' },
    },
    {
      name: "a URL embedded in a query value",
      value: { text: "See https://example.com/?source=https://outside.example.org/y" },
      rejected: { url: "https://outside.example.org/y", path: '$["text"]' },
    },
    {
      name: "a URL embedded in a standalone target",
      value: { text: "https://example.com/?source=https://outside.example.org/y" },
      rejected: { url: "https://outside.example.org/y", path: '$["text"]' },
    },
    {
      name: "a bare IPv6 URL inside prose",
      value: { text: "See https://[2001:db8::1]/y for details" },
      rejected: { url: "https://[2001:db8::1]/y", path: '$["text"]' },
    },
    {
      name: "a URL in an object key",
      value: { "https://outside.example.org/y": "example text" },
      rejected: { url: "https://outside.example.org/y", path: '$["https://outside.example.org/y"] (key)' },
    },
  ])("rejects $name", ({ value, rejected }) => {
    expect(reportUrls(value).filter(({ url }) => !isAllowedUrl(url))).toContainEqual(rejected);
  });

  it.each([
    {
      name: "two allowed URLs on separate lines",
      text: " https://github.com/vitejs/vite\nhttps://example.com/help",
      allowed: ["https://github.com/vitejs/vite", "https://example.com/help"],
    },
    {
      name: "an allowed URL after a nonbreaking space",
      text: "\u00a0https://example.com",
      allowed: ["https://example.com"],
    },
    {
      name: "a nonbreaking space after a URL without a path",
      text: "https://example.com\u00a0",
      allowed: ["https://example.com"],
    },
    {
      name: "two unstructured URLs whose concatenation changes the host",
      text: "https://example.com\nhttps://example.com/help",
      allowed: ["https://example.com", "https://example.com/help"],
    },
    {
      name: "a standalone URL padded by URL-parser controls",
      text: "\u0000https://example.com/path(extra)\u001f",
      allowed: ["\u0000https://example.com/path(extra)\u001f"],
    },
  ])("accepts $name", ({ text, allowed }) => {
    const urls = reportUrls({ text });
    expect(urls).toEqual(allowed.map((url) => ({ url, path: '$["text"]' })));
    expect(urls.every(({ url }) => isAllowedUrl(url))).toBe(true);
  });

  it("accepts a standalone URL with a decoded newline inside the allowed hostname", () => {
    const url = "https://exa\nmple.com/y";
    const urls = reportUrls({ text: url });
    expect(urls).toContainEqual({ url, path: '$["text"]' });
    expect(urls.filter(({ url: target }) => !isAllowedUrl(target))).toEqual([]);
  });
});
