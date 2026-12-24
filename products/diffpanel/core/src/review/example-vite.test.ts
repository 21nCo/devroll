import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { inlineReportSegments, REPORT_BLOCK_TYPES, validateReviewRequest, type ReportBlock } from "../index.js";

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

/** Schemes whose URLs read the text after the colon as an authority, even with no slashes or with backslashes. */
const SPECIAL_SCHEMES = new Set(["http", "https", "ws", "wss", "ftp", "file"]);

/** Punctuation and brackets that can close a phrase after a URL. */
const CLOSING = /[)\].,;:!?'"]/;

/** A URL as a range of the text it was found in, so nested URLs do not each hold a copy of the text they share. */
type UrlRange = { source: string; start: number; end: number };

function wholeRange(source: string): UrlRange {
  return { source, start: 0, end: source.length };
}

type UrlBoundaries = {
  /** Where a bare URL read from each position ends. */
  urlEnd: Int32Array;
  /** The next whitespace. */
  tokenEnd: Int32Array;
  /** The next character that ends an authority. */
  authorityEnd: Int32Array;
  /** The last @ before the authority ends, or -1. A parser reads everything before it as user information. */
  userInfoEnd: Int32Array;
  /** At a token end: where a host carried over the line breaks or tabs there ends, or -1. */
  hostJoin: Int32Array;
  /** At a token end: where a path carried over the Unicode whitespace there ends, or -1. */
  pathJoin: Int32Array;
};

/**
 * The boundaries every URL in the text shares, read once from right to left, so nested URLs are not each rescanned.
 *
 * A bare URL ends at whitespace, or at a closing bracket that wraps it: one with only closing punctuation and brackets
 * between it and the whitespace. A parenthesis opened inside the URL, or a bracket that closes an IPv6 address, does
 * not wrap it. Any other bracket stays in the URL.
 */
function urlBoundaries(text: string): UrlBoundaries {
  const size = text.length;
  const positions = (value: number) => new Int32Array(size + 1).fill(value);
  const urlEnd = positions(size);
  const tokenEnd = positions(size);
  const authorityEnd = positions(size);
  const userInfoEnd = positions(-1);
  const hostJoin = positions(-1);
  const pathJoin = positions(-1);
  const ipv6Ends = new Set([...text.matchAll(/\[[a-f\d:.]+\]/gi)].map((match) => match.index + match[0].length - 1));

  // The token being read, or the one after the whitespace being read.
  let end = size;
  let closing = true;
  let wrappingParens: number[] = [];
  let wrappingBracket = size;
  let opened = 0;
  let closed = 0;
  let hostLike = false;
  // The whitespace being read.
  let gapEnd = size;
  let gapHasSpace = false;
  let gapHasUnicode = false;

  for (let index = size - 1; index >= 0; index -= 1) {
    const char = text[index]!;
    const endsAuthority = /[/?#\\]/.test(char);
    authorityEnd[index] = endsAuthority ? index : authorityEnd[index + 1]!;
    if (!endsAuthority) {
      userInfoEnd[index] = char === "@" ? Math.max(index, userInfoEnd[index + 1]!) : userInfoEnd[index + 1]!;
    }
    const afterToken = index + 1 < size && !/\s/.test(text[index + 1]!);
    if (/\s/.test(char)) {
      if (index + 1 === size || afterToken) {
        gapEnd = index + 1;
        gapHasSpace = false;
        gapHasUnicode = false;
      }
      gapHasSpace ||= char === " ";
      gapHasUnicode ||= !/[\t\r\n ]/.test(char);
      if (gapEnd < size && !gapHasSpace) {
        // URL parsing drops line breaks and tabs, and keeps other Unicode whitespace in a path.
        if (gapHasUnicode) pathJoin[index] = urlEnd[gapEnd]!;
        else hostJoin[index] = hostLike ? urlEnd[gapEnd]! : hostJoin[end]!;
      }
      urlEnd[index] = index;
      tokenEnd[index] = index;
      continue;
    }
    if (!afterToken) {
      end = index + 1;
      closing = true;
      wrappingParens = [];
      wrappingBracket = size;
      opened = 0;
      closed = 0;
      hostLike = false;
    }
    closing &&= CLOSING.test(char);
    if (closing) {
      if (char === ")") wrappingParens.push(index);
      else if (char === "]" && !ipv6Ends.has(index)) wrappingBracket = index;
    } else {
      // A word after a line break is ordinary text. One with a dot or another URL character can continue a host.
      hostLike ||= /[.:/\\?#%]/.test(char);
      if (char === ")") closed += 1;
      else if (char === "(" && closed > 0) closed -= 1;
      else if (char === "(") opened += 1;
    }
    tokenEnd[index] = end;
    // Each parenthesis opened inside the URL takes one closing parenthesis before the next one wraps it.
    urlEnd[index] = Math.min(end, wrappingBracket, wrappingParens[wrappingParens.length - 1 - opened] ?? end);
  }
  return { urlEnd, tokenEnd, authorityEnd, userInfoEnd, hostJoin, pathJoin };
}

/** The slashes a parser accepts after a special scheme's colon, with the line breaks and tabs it drops. */
const SCHEME_SEPARATOR = /[/\\\t\r\n]/;

/**
 * The URLs a parser could read in prose. Each starts at a scheme, so a URL cannot hide behind a line break or tab
 * (which URL parsing drops) in its `://`, or behind backslashes or a missing slash after a special scheme. A special
 * scheme and a colon with text right after them, such as `file:foo`, count as a URL on purpose. Where a parser could
 * read on past the end of the URL, the longer reading is listed too: up to a later `@` in the authority, over a line
 * break or tab in the host, or over a no-break space in the path.
 */
function bareUrls(text: string): UrlRange[] {
  const urls: UrlRange[] = [];
  const { urlEnd, tokenEnd, authorityEnd, userInfoEnd, hostJoin, pathJoin } = urlBoundaries(text);
  // Walk the colons, and read each scheme backwards, so a long run of scheme characters is read once.
  for (let colon = text.indexOf(":"); colon !== -1; colon = text.indexOf(":", colon + 1)) {
    let start = colon;
    while (start > 0 && /[a-z\d+.-]/i.test(text[start - 1]!)) start -= 1;
    while (start < colon && !/[a-z]/i.test(text[start]!)) start += 1;
    if (start === colon) continue;
    let from = colon + 1;
    while (from < text.length && SCHEME_SEPARATOR.test(text[from]!)) from += 1;
    const slashes = text.slice(colon + 1, from).replace(/[\t\r\n]/g, "");
    const special = SPECIAL_SCHEMES.has(text.slice(start, colon).toLowerCase());
    if (!special && !slashes.startsWith("//")) continue;
    const end = urlEnd[from]!;
    if (end === from) continue;
    urls.push({ source: text, start, end });
    const gap = tokenEnd[from]!;
    let longerEnd = -1;
    if (userInfoEnd[from]! >= end) longerEnd = urlEnd[userInfoEnd[from]! + 1]!;
    else if (authorityEnd[from]! >= gap) longerEnd = hostJoin[gap]!;
    else if (end === gap) longerEnd = pathJoin[gap]!;
    if (longerEnd > end) urls.push({ source: text, start, end: longerEnd });
  }
  return urls;
}

/** Whether the text before `end` finishes in a colon and any separator: a scheme the next URL would complete. */
function unfinishedScheme(text: string, end: number): boolean {
  let index = end;
  while (index > 0 && SCHEME_SEPARATOR.test(text[index - 1]!)) index -= 1;
  return text[index - 1] === ":";
}

/**
 * Prose split where a line break or tab starts a separate URL, in one pass over the whitespace runs. The next URL is
 * one that `bareUrls` finds, so both read slashes, line breaks and tabs after a scheme the same way. A `://` with
 * nothing after it also starts a segment.
 */
function proseUrlSegments(text: string): string[] {
  if (!/[\t\r\n]/.test(text)) return [text];
  const segments: string[] = [];
  // Where the shortest reading of the URL at each start ends.
  const urlEnds = new Map(bareUrls(text).reverse().map((url) => [url.start, url.end]));
  // A segment is trimmed, so a scheme with only controls after it is not a separate URL.
  const startsUrl = (at: number) => bareUrls(trimUrlWhitespace(text.slice(at, urlEnds.get(at) ?? at))).length > 0;
  const scheme = /[a-z][a-z\d+.-]*:\/\//iy;
  let start = 0;
  for (const { 0: whitespace, index } of text.matchAll(/\s+/g)) {
    if (!/[\t\r\n]/.test(whitespace)) continue;
    const next = index + whitespace.length;
    scheme.lastIndex = next;
    if (!scheme.test(text) && !startsUrl(next)) continue;
    // A colon before the whitespace leaves an unfinished scheme, which the next URL would complete.
    if (unfinishedScheme(text, index)) continue;
    segments.push(trimUrlWhitespace(text.slice(start, index)));
    start = next;
  }
  if (segments.length === 0) return [text];
  segments.push(trimUrlWhitespace(text.slice(start)));
  return segments;
}

function urlTargets(text: string, fullTarget = false): UrlRange[] {
  const normalized = trimUrlWhitespace(text).replace(/[\t\r\n]/g, "");
  const startsWithUrl = /^[a-z][a-z\d+.-]*:\/\//i.test(normalized);
  const endTrimmed = normalized.trimEnd();
  // Unicode whitespace can belong to a valid URL path.
  const checkWhole = fullTarget ||
    (startsWithUrl && !/\s/.test(endTrimmed) && (endTrimmed === normalized || URL.canParse(text)));
  if (!checkWhole) return bareUrls(text);
  // The full target covers the opening scheme. Keep scanning for any nested schemes.
  return [wholeRange(text), ...bareUrls(startsWithUrl ? text.slice(text.indexOf(":") + 1) : text)];
}

/** A line break or tab, then one last word: a label such as a URL with `Docs` on the next line is not one URL. */
const WRAPPED_WORD = /^[^\t\r\n]+[\t\r\n]+[\p{L}\p{N}]+$/u;

/** The URLs in part of a link label. A URL wrapped inside its host is read whole when that reading is allowed. */
function labelUrls(segment: string): UrlRange[] {
  return WRAPPED_WORD.test(segment) && !isAllowedUrl(segment) ? bareUrls(segment) : urlTargets(segment);
}

/** Every URL a string can carry: whole structured fields, inline link targets, and URLs in inline text and labels. */
function reportUrlRanges(value: unknown): { range: UrlRange; path: string }[] {
  return reportStrings(value).flatMap(({ text, path, urlField }) => {
    const urls: UrlRange[][] = [];
    if (urlField) urls.push(urlTargets(text, true));
    else {
      const spans = inlineReportSegments(text);
      for (const { text: spanText, link } of spans) {
        if (link?.url !== undefined) urls.push(urlTargets(link.url, true));
        if (link?.to !== undefined) urls.push(urlTargets(`r:${link.to}${link.at === undefined ? "" : `#${link.at}`}`));
        const prose = spans.length > 1 || link ? trimUrlWhitespace(spanText) : spanText;
        for (const segment of proseUrlSegments(prose)) {
          urls.push(link ? labelUrls(segment) : urlTargets(segment));
        }
      }
    }
    return urls.flat().map((range) => ({ range, path }));
  });
}

function namedUrl({ range, path }: { range: UrlRange; path: string }): { url: string; path: string } {
  return { url: range.source.slice(range.start, range.end), path };
}

function reportUrls(value: unknown): { url: string; path: string }[] {
  return reportUrlRanges(value).map(namedUrl);
}

/** The URLs that are not allowed. Only these are copied out of their text, to name them. */
function rejectedReportUrls(value: unknown): { url: string; path: string }[] {
  return reportUrlRanges(value).filter(({ range }) => !isAllowedRange(range)).map(namedUrl);
}

/**
 * Where the URL's authority ends, with the character that ends it, or -1 when it holds more than two colons. An allowed
 * authority has at most two, as in `:@example.com:443`, so of many schemes nested in one authority only the last few
 * are read to its end.
 */
function originEnd({ source, start, end }: UrlRange): number {
  let index = source.indexOf(":", start) + 1;
  if (index === 0) return -1;
  while (index < end && SCHEME_SEPARATOR.test(source[index]!)) index += 1;
  for (let colons = 0; index < end; index += 1) {
    if (/[/?#\\]/.test(source[index]!)) return index + 1;
    if (source[index] === ":") colons += 1;
    if (colons > 2) return -1;
  }
  return end;
}

const VITE_REPOSITORY = "https://github.com/vitejs/vite";

function isAllowedRange(range: UrlRange): boolean {
  const { source, start, end } = range;
  if (end - start === VITE_REPOSITORY.length && source.startsWith(VITE_REPOSITORY, start)) return true;
  // Nothing after the authority changes the host or user information, or makes the URL invalid. The character that ends
  // the authority is parsed with it, because a parser would trim a space or control left at the end.
  const authorityEnd = originEnd(range);
  const parsedUrl = authorityEnd === -1 ? null : URL.parse(source.slice(start, authorityEnd));
  return parsedUrl !== null && parsedUrl.protocol === "https:" && parsedUrl.hostname === "example.com" &&
    parsedUrl.username === "" && parsedUrl.password === "";
}

function isAllowedUrl(url: string): boolean {
  return isAllowedRange(wholeRange(url));
}

function allBlocks(blocks: ReportBlock[]): ReportBlock[] {
  return blocks.flatMap((block) => block.type === "section" || block.type === "columns"
    ? [block, ...allBlocks(block.blocks)]
    : [block]);
}

/**
 * The line totals of the largest-merged-PRs table, in row order. Each is read from the row's displayed `+a / -d`
 * cell, and must equal the row's sort key. The totals must be in descending order.
 */
function mergedPrTotals(value: unknown): number[] {
  const result = validateReviewRequest(value);
  if (!result.valid) throw new Error(result.errors.join("\n"));
  const item = result.request.items[0];
  if (item?.type !== "report") throw new Error("Expected a report item");
  const table = allBlocks(item.report.blocks).filter((block) => block.type === "table")
    .find((block) => block.id === "merged");
  if (table === undefined) throw new Error("Expected a table with id merged");
  const totals = table.rows.map((row) => {
    const cell = /^\+(\d+) \/ -(\d+)$/.exec(row.cells[2] ?? "");
    if (cell === null) throw new Error(`${row.id}: the lines changed cell is not "+added / -deleted"`);
    const total = Number(cell[1]) + Number(cell[2]);
    if (row.sort?.[2] !== total) throw new Error(`${row.id}: displayed total ${total}, sort key ${row.sort?.[2]}`);
    return total;
  });
  if (totals.some((total, index) => index > 0 && total > totals[index - 1]!)) {
    throw new Error(`Totals are not in descending order: ${totals.join(", ")}`);
  }
  return totals;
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
    expect(reportUrlRanges(example).length).toBeGreaterThan(0);
    // Only a rejected URL is copied out of its text. A failure lists each one with its field path.
    expect(rejectedReportUrls(example)).toEqual([]);
  });

  it("stays under about 300 lines", () => {
    expect(raw.replace(/\n$/, "").split("\n").length).toBeLessThanOrEqual(300);
  });
});

describe("vite-week URL check", () => {
  const TEXT = '$["text"]';
  // Each row: the case name, the report value, the URL that must be rejected, and the field path it is reported at.
  const rejectedUrls: [name: string, value: unknown, url: string, path?: string][] = [
    ["a second bare URL after a leading URL",
      { text: "https://example.com/x then HTTPS://outside.example.org/y" }, "HTTPS://outside.example.org/y"],
    ["a full inline target after a leading URL",
      { text: "https://example.com/x then [label](https://github.com/vitejs/vite(extra))" },
      "https://github.com/vitejs/vite(extra)"],
    ["a full structured URL with leading whitespace",
      { rows: [{ link: { url: " https://github.com/vitejs/vite(extra)" } }] },
      " https://github.com/vitejs/vite(extra)", '$["rows"][0]["link"]["url"]'],
    ["a full standalone URL with trailing whitespace",
      { text: "https://github.com/vitejs/vite(extra) " }, "https://github.com/vitejs/vite(extra) "],
    ["a complete target before a line-separated URL",
      { text: "https://github.com/vitejs/vite(extra)\n  https://example.com/help" },
      "https://github.com/vitejs/vite(extra)"],
    ["a nonbreaking space in the path of a standalone URL",
      { text: "https://github.com/vitejs/vite\u00a0" }, "https://github.com/vitejs/vite\u00a0"],
    ["line separators inside a structured URL",
      { url: "https://example.com\nhttps://example.com" }, "https://example.com\nhttps://example.com", '$["url"]'],
    ["a standalone URL containing a JSON-escaped newline",
      JSON.parse('{"text":"https://\\noutside.example.org/y"}') as unknown, "https://\noutside.example.org/y"],
    ["a bare URL immediately after a numbered prefix",
      { text: "1.https://outside.example.org/y" }, "https://outside.example.org/y"],
    ["a URL embedded in a query value",
      { text: "See https://example.com/?source=https://outside.example.org/y" }, "https://outside.example.org/y"],
    ["a URL embedded in a standalone target",
      { text: "https://example.com/?source=https://outside.example.org/y" }, "https://outside.example.org/y"],
    ["a bare IPv6 URL inside prose",
      { text: "See https://[2001:db8::1]/y for details" }, "https://[2001:db8::1]/y"],
    ["a URL in an object key",
      { "https://outside.example.org/y": "example text" }, "https://outside.example.org/y",
      '$["https://outside.example.org/y"] (key)'],
  ];

  const rejectedCases = rejectedUrls.map(([name, value, url, path = TEXT]) => ({ name, value, rejected: { url, path } }));

  it.each(rejectedCases)("rejects $name", ({ value, rejected }) => {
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

describe("vite-week URL check: closed set of forms", () => {
  // Built at runtime, so no committed line reads as a URL with user information.
  const AT = String.fromCharCode(64);
  const at = (path: string) => ({ path });

  it("accepts a valid inline link whose label spans a line break", () => {
    for (const text of [
      "[Docs:\nhttps://example.com](https://example.com/help)",
      "https://github.com/vitejs/vite [Docs:\nhttps://example.com](https://example.com/help)",
    ]) {
      const urls = reportUrls({ text });
      expect(urls.filter(({ url }) => !isAllowedUrl(url)), text).toEqual([]);
      expect(urls).toContainEqual({ url: "https://example.com/help", ...at('$["text"]') });
    }
  });

  it.each(["\n", "\r\n", "\t", " ", "\u00a0"])("scans a long whitespace run once (%j)", (whitespace) => {
    // Quadratic scanning took about 800 ms for 32,000 newlines. Linear scanning takes a few milliseconds.
    const run = whitespace.repeat(32_000);
    const started = performance.now();
    for (const text of [`See https://example.com${run}`, `${run}https://example.com/help`, `a${run}b`]) {
      reportUrls({ text });
    }
    // Many special-scheme colons with no slash, each followed by a space, then the run.
    reportUrls({ text: `${"http:x ".repeat(20_000)}${run}end` });
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it.each([
    { name: "a space", gap: " " },
    { name: "a no-break space", gap: "\u00a0" },
    { name: "a line break", gap: "\n" },
    { name: "a tab", gap: "\t" },
  ])("rejects an allowed URL, $name and an @ sign before another host", ({ gap }) => {
    const url = `https://example.com${gap}${AT}outside.example.org/y`;
    expect(URL.parse(url)?.hostname).toBe("outside.example.org");
    expect(reportUrls({ text: `See ${url} for details` }).filter(({ url: found }) => !isAllowedUrl(found)))
      .toContainEqual({ url, ...at('$["text"]') });
    expect(reportUrls({ text: url }).filter(({ url: found }) => !isAllowedUrl(found)))
      .toContainEqual({ url, ...at('$["text"]') });
  });

  it.each([
    { name: "a line break after the colon", url: "https:\n//outside.example.org/y" },
    { name: "a line break between the slashes", url: "https:/\n/outside.example.org/y" },
    { name: "a tab after the colon", url: "https:\t//outside.example.org/y" },
    { name: "backslashes", url: "https:\\\\outside.example.org/y" },
    { name: "no slashes", url: "https:outside.example.org/y" },
  ])("rejects a URL with $name in prose", ({ url }) => {
    expect(URL.parse(url)?.hostname).toBe("outside.example.org");
    for (const text of [`See ${url}`, url]) {
      expect(reportUrls({ text }).filter(({ url: found }) => !isAllowedUrl(found)), text)
        .toContainEqual({ url, ...at('$["text"]') });
    }
  });

  it("rejects a line break inside the :// of a URL in another URL's query", () => {
    const nested = "https:\n//outside.example.org/y";
    expect(reportUrls({ text: `https://example.com/?u=${nested}` }).filter(({ url }) => !isAllowedUrl(url)))
      .toContainEqual({ url: nested, ...at('$["text"]') });
  });

  it("rejects a bare URL cut short by a parenthesis in its path", () => {
    const text = "https://github.com/vitejs/vite(extra) https://example.com/help";
    expect(reportUrls({ text }).filter(({ url }) => !isAllowedUrl(url)))
      .toContainEqual({ url: "https://github.com/vitejs/vite(extra)", ...at('$["text"]') });
  });

  it("accepts an @ sign in a path or after whitespace that follows a path", () => {
    const text = `https://example.com/a ${AT}b and https://example.com/page${AT}section`;
    const urls = reportUrls({ text });
    expect(urls).toEqual([
      { url: "https://example.com/a", path: '$["text"]' },
      { url: `https://example.com/page${AT}section`, path: '$["text"]' },
    ]);
    expect(urls.every(({ url }) => isAllowedUrl(url))).toBe(true);
  });

  it.each([
    { name: "a closing parenthesis before user information", url: `https://example.com)${AT}outside.example.org/y` },
    { name: "a closing bracket before user information", url: `https://example.com]${AT}outside.example.org/y` },
    { name: "a closing parenthesis inside the path", url: "https://github.com/vitejs/vite)extra" },
    { name: "a closing bracket inside the path", url: "https://github.com/vitejs/vite]extra" },
  ])("rejects a bare URL with $name", ({ url }) => {
    for (const text of [`See ${url} for details`, `${url} and more`]) {
      expect(reportUrls({ text }).filter(({ url: found }) => !isAllowedUrl(found)), text)
        .toContainEqual({ url, ...at('$["text"]') });
    }
  });

  it.each([
    "https://github.com/vitejs/vite).extra",
    "https://github.com/vitejs/vite).json",
    "https://github.com/vitejs/vite]:x",
    `https://example.com).${AT}outside.example.org/y`,
  ])("rejects a bare URL whose closing bracket is followed by more URL text: %s", (url) => {
    for (const text of [`See ${url} for details`, `${url} and more`]) {
      expect(reportUrls({ text }).filter(({ url: found }) => !isAllowedUrl(found)), text)
        .toContainEqual({ url, ...at('$["text"]') });
    }
  });

  it.each([
    "https:\nhttps://example.com/help",
    "https:/\nhttps://example.com/help",
    "https:\\\nhttps://example.com/help",
  ])("rejects an unfinished special scheme before a line-separated URL: %j", (url) => {
    expect(URL.parse(url)?.hostname).toBe("https");
    for (const text of [url, `See ${url}`, `https://example.com/?u=${url}`]) {
      expect(reportUrls({ text }).filter(({ url: found }) => !isAllowedUrl(found)), text)
        .toContainEqual({ url, ...at('$["text"]') });
    }
  });

  it.each([
    "(see https://example.com/help).",
    "(see https://example.com/help), then",
    "(see https://example.com/help).)",
    "[see https://example.com/help]!",
  ])("ends a bare URL at a closing bracket that wraps it: %s", (text) => {
    const urls = reportUrls({ text });
    expect(urls).toEqual([{ url: "https://example.com/help", ...at('$["text"]') }]);
  });

  it.each([
    { text: "(see https://example.com/help)", allowed: ["https://example.com/help"] },
    { text: "(see https://github.com/vitejs/vite)", allowed: ["https://github.com/vitejs/vite"] },
    { text: "(see https://example.com/a(b)c)", allowed: ["https://example.com/a(b)c"] },
  ])("accepts a bare URL in parentheses in prose: $text", ({ text, allowed }) => {
    const urls = reportUrls({ text });
    expect(urls).toEqual(allowed.map((url) => ({ url, ...at('$["text"]') })));
    expect(urls.every(({ url }) => isAllowedUrl(url))).toBe(true);
  });

  const rejected = (text: string) => rejectedReportUrls({ text });

  it.each([")", "]"].flatMap((bracket) => [" ", "\t", "\n", "\u00a0"].map((gap) => ({ bracket, gap }))))(
    "rejects an allowed host, $bracket, whitespace ($gap) and an @ sign before another host", ({ bracket, gap }) => {
      const url = `https://example.com${bracket}${gap}${AT}outside.example.org/y`;
      expect(URL.parse(url)?.hostname).toBe("outside.example.org");
      for (const text of [url, `See ${url} for details`]) {
        expect(rejected(text), text).toContainEqual({ url, ...at('$["text"]') });
      }
    });

  it.each([
    { url: "https:\t/\nhttps://example.com/help" },
    { url: "https:/\t\\\r\nhttps://example.com/help" },
  ])("rejects a tab among the slashes of an unfinished scheme before a line-separated URL: $url", ({ url }) => {
    expect(URL.parse(url)?.hostname).toBe("https");
    for (const text of [url, `See ${url}`]) {
      expect(rejected(text), text).toContainEqual({ url, ...at('$["text"]') });
    }
  });

  it("rejects user information after other text in the authority", () => {
    for (const words of ["x", "and then x"]) {
      const url = `https://example.com ${words}${AT}outside.example.org/y`;
      expect(URL.parse(url)?.hostname).toBe("outside.example.org");
      for (const text of [url, `See ${url} for details`]) {
        expect(rejected(text), text).toContainEqual({ url, ...at('$["text"]') });
      }
    }
  });

  it("accepts a URL, a line break and a word in an inline label, and still checks the label and the target", () => {
    for (const label of ["https://github.com/vitejs/vite", "https://example.com"]) {
      expect(reportUrls({ text: `[${label}\nDocs](https://example.com/help)` })).toEqual([
        { url: "https://example.com/help", ...at('$["text"]') },
        { url: label, ...at('$["text"]') },
      ]);
    }
    const outside = "https://outside.example.org/y";
    for (const text of [`[${outside}\nDocs](https://example.com/help)`, `[https://example.com\nDocs](${outside})`]) {
      expect(rejected(text), text).toEqual([{ url: outside, ...at('$["text"]') }]);
    }
  });

  it("accepts a line break inside an allowed host in an inline label", () => {
    const label = "https://example.\ncom";
    expect(URL.parse(label)?.hostname).toBe("example.com");
    const text = `[${label}](https://example.com/help)`;
    expect(reportUrls({ text })).toContainEqual({ url: label, ...at('$["text"]') });
    expect(rejected(text)).toEqual([]);
  });

  it.each([" ", "\u0001", "\u001f"])("rejects a space or control (%j) between an allowed host and its path", (gap) => {
    for (const rest of ["/y", "?y", "#y", "\\y"]) {
      const url = `https://example.com${gap}${rest}`;
      expect(URL.parse(url), url).toBeNull();
      expect(rejectedReportUrls({ url }), url).toEqual([{ url, path: '$["url"]' }]);
    }
  });

  it.each(["\t", "\n", "\r\n"])("accepts a long run of %j inside an allowed host, which URL parsing drops", (gap) => {
    const url = `https://exa${gap.repeat(2_000)}mple.com/y`;
    expect(URL.parse(url)?.hostname).toBe("example.com");
    expect(rejected(url)).toEqual([]);
    expect(rejectedReportUrls({ url })).toEqual([]);
  });

  it.each(["https://example.com/?u=", "https:", "http:x)"])("scans repeated nested schemes once: %s", (scheme) => {
    // Quadratic scanning took seconds for 8,000 repeats. Linear scanning takes a few milliseconds.
    const text = scheme.repeat(8_000);
    const started = performance.now();
    for (const repeated of [text, `See ${text}`]) {
      const urls = reportUrlRanges({ text: repeated });
      expect(urls.length).toBeGreaterThan(1);
      const rejectedCount = urls.filter(({ range }) => !isAllowedRange(range)).length;
      // Every URL nested in an allowed query is allowed, so the check copies none of them.
      if (scheme.includes("?u=")) expect(rejectedCount).toBe(0);
      // Nested URLs are ranges of one shared text. A URL that opens the string is a range of the whole string.
      expect(new Set(urls.map(({ range }) => range.source)).size).toBeLessThanOrEqual(2);
    }
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it.each([
    { name: "a line break inside a host", url: "https://example.com\nevil.example.org/y" },
    { name: "two line breaks inside a host", url: "https://example.com\nevil\n.example.org/y" },
    { name: "a no-break space inside a path", url: "https://github.com/vitejs/vite\u00a0extra" },
  ])("rejects $name in prose", ({ url }) => {
    expect(isAllowedUrl(url)).toBe(false);
    for (const text of [`See ${url}`, `See ${url} for details`, `${url} and more`]) {
      expect(rejected(text), text).toContainEqual({ url, ...at('$["text"]') });
    }
  });

  it("accepts an ordinary word on the line after a URL in prose", () => {
    expect(rejected("See https://example.com\nfor details, or https://github.com/vitejs/vite\nfor code.")).toEqual([]);
  });

  // The choice for a special scheme and a colon with no slashes: it is a URL, because a parser reads one.
  it.each(["file:foo", "ws:x"])("rejects a special scheme and a colon with no slashes in prose: %s", (url) => {
    // The check already did this, so this test records the behavior and guards it.
    expect(rejected(`See ${url} for details`)).toEqual([{ url, ...at('$["text"]') }]);
  });

  it.each(["file:foo", "ws:x"])("reads %s on the line after a URL as a URL of its own", (url) => {
    for (const before of ["https://example.com", "https://github.com/vitejs/vite"]) {
      expect(rejected(`${before}\n${url}`), before).toEqual([{ url, ...at('$["text"]') }]);
    }
  });

  it.each([
    "https:\t//example.com/help",
    "https:/\t/example.com/help",
    "https:\n//example.com/help",
    "https:\\\\example.com/help",
    "https:example.com/help",
  ])("accepts two allowed URLs on separate lines when the second is written as %j", (second) => {
    expect(URL.parse(second)?.href).toBe("https://example.com/help");
    for (const first of ["https://example.com", "https://github.com/vitejs/vite"]) {
      for (const text of [`${first}\n${second}`, `See ${first}\n${second}`, `[${first}\n${second}](${first})`]) {
        const urls = reportUrls({ text });
        expect(urls, text).toContainEqual({ url: first, ...at('$["text"]') });
        expect(urls, text).toContainEqual({ url: second, ...at('$["text"]') });
        expect(rejected(text), text).toEqual([]);
      }
    }
  });

  it("rejects a scheme with only a control after it on the line after a URL", () => {
    for (const text of ["https://example.com\nhttps:\u0001", "https://example.com\nhttps:)\u0001"]) {
      expect(rejected(text), JSON.stringify(text)).not.toEqual([]);
    }
  });

  it("still rejects a second line-separated URL on another host, however its slashes are written", () => {
    for (const url of ["https:\t//outside.example.org/y", "https:outside.example.org/y"]) {
      for (const text of [`https://example.com\n${url}`, `See https://example.com\n${url}`]) {
        expect(rejected(text), text).toEqual([{ url, ...at('$["text"]') }]);
      }
    }
  });
});

describe("vite-week largest merged PRs table", () => {
  /** The example with one cell or sort key of the SSR row changed. */
  function withSsrRow(change: (row: { cells: string[]; sort: (number | null)[] }) => void): unknown {
    const copy = structuredClone(example) as { items: { report: { blocks: unknown[] } }[] };
    const rows: { id: string; cells: string[]; sort: (number | null)[] }[] = [];
    const visit = (value: unknown): void => {
      if (Array.isArray(value)) value.forEach(visit);
      else if (typeof value === "object" && value !== null) {
        const { id, rows: found } = value as { id?: unknown; rows?: unknown };
        if (id === "merged" && Array.isArray(found)) rows.push(...(found as typeof rows));
        Object.values(value).forEach(visit);
      }
    };
    visit(copy);
    change(rows.find((row) => row.id === "pr-docs-ssr")!);
    return copy;
  }

  it("sums each row's displayed additions and deletions to its sort key, in descending order", () => {
    expect(mergedPrTotals(example)).toEqual([600, 425, 420, 48]);
  });

  it("fails when a displayed cell no longer matches its sort key", () => {
    const changed = withSsrRow((row) => { row.cells[2] = "+10 / -5"; });
    expect(() => mergedPrTotals(changed)).toThrow(/pr-docs-ssr/);
  });

  it("fails when a sort key no longer matches its displayed cell", () => {
    const changed = withSsrRow((row) => { row.sort[2] = 480; });
    expect(() => mergedPrTotals(changed)).toThrow(/pr-docs-ssr/);
  });

  it("fails when the totals are not in descending order", () => {
    const changed = withSsrRow((row) => { row.cells[2] = "+100 / -50"; row.sort[2] = 150; });
    expect(() => mergedPrTotals(changed)).toThrow(/descending/);
  });

  it("fails when the table is missing", () => {
    const text = JSON.stringify(example).replaceAll('"merged"', '"gone"');
    expect(text).not.toBe(JSON.stringify(example));
    expect(() => mergedPrTotals(JSON.parse(text))).toThrow(/merged/);
  });
});
