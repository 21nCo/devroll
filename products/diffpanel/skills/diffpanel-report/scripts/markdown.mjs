// A routine's Markdown report -> Diffpanel report blocks. Diffpanel shows plain text with inline http links,
// so emphasis and code marks go, headings become sections, and tables and lists become their own blocks.
const MAX_DEPTH = 4;
const SECRETS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(?:gh[pousr]_|github_pat_|sk-|sk_live_|sk_test_|rk_live_|xox[abeprs]-|whsec_|npm_|lin_api_|ntn_|glpat-|AIza|hf_)[A-Za-z0-9_-]{12,}/g,
  /\bA[KS]IA[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g,
  /(?<=:\/\/)[^\s/:@]+:[^\s/@]+(?=@)/g,
  /(?<=\b(?:bearer|basic)\s+)[A-Za-z0-9._~+/=-]{16,}/gi,
  /(?<=\b[\w-]*(?:token|secret|password|passwd|signature|api[ _-]?key|private[ _-]?key)[*_"'`]*\s*[:=]\s*[*_"'`]*\s*)(?:[A-Za-z0-9._~+/=-]{12,}|(?=[\w.-]*\d)(?=[\w.-]*[A-Za-z])[\w.-]{6,})/gi,
];
export function redact(text) {
  let removed = 0;
  for (const pattern of SECRETS) text = text.replace(pattern, () => { removed += 1; return "[removed]"; });
  return { text, removed };
}

/** Inline Markdown -> plain text with `[label](https://…)` links. */
export function inline(source) {
  const kept = [];
  const keep = (value) => `\uE000${kept.push(value) - 1}\uE000`;
  const label = (value) => plain(value).replace(/\[/g, "(").replace(/\]/g, ")").trim();
  const plain = (value) => value
    .replace(/\*\*\*?(?=\S)([\s\S]*?\S)\*\*\*?/g, "$1").replace(/__(?=\S)([^_]*\S)__/g, "$1")
    .replace(/(?<![\w*])\*(?=\S)([^*\n]*\S)\*(?![\w*])/g, "$1").replace(/(?<!\w)_(?=\S)([^_\n]*\S)_(?!\w)/g, "$1")
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "$1");
  const link = (text, url) => {
    if (/^https?:/i.test(url) && !URL.canParse(url)) return label(text) || keep(url); // Diffpanel refuses the whole report
    if (/^https?:\/\/\S+$/i.test(url)) return keep(`[${label(text) || url.replace(/^https?:\/\//i, "")}](${balanced(url)})`);
    const item = /^item:(\d+)$/.exec(url);
    return item ? `${label(text)} (item ${item[1]})` : label(text);
  };
  const out = source.replace(/\uE000/g, "")
    .replace(/\s*<br\s*\/?>\s*/gi, " · ")
    .replace(/<\/?(?:details|summary|sub|sup|p|div|span|b|i|em|strong|kbd|u)\b[^>]*>/gi, "")
    .replace(/(`+)(.+?)\1(?!`)/g, (_, _ticks, code) => keep(code.trim()))
    .replace(/\\([\\`*_{}[\]()#+\-.!|~<>$])/g, (_, char) => keep(char))
    .replace(/!?\[((?:[^[\]]|\[[^[\]]*\])+)\]\(\s*<?((?:[^\s()<>]|\([^\s()]*\))+)>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g, (_, text, url) => link(text, url))
    .replace(/<(https?:\/\/[^\s<>]+)>/gi, (_, url) => link("", url))
    .replace(/(?<![(\w])https?:\/\/[^\s<>\uE000|]+/gi, (match) => {
      let url = match.replace(/[.,;:!?'"*]+$/, "");
      while (url.endsWith(")") && url.split(")").length > url.split("(").length) url = url.slice(0, -1);
      return link("", url) + match.slice(url.length);
    });
  let text = plain(out).replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  // A label can itself hold a kept value, so restore until none is left.
  for (let i = 0; i < 4 && text.includes("\uE000"); i++) text = text.replace(/\uE000(\d+)\uE000/g, (_, n) => kept[n]);
  return text.replace(/[ \t]+/g, " ").trim();
}
const balanced = (url) => (url.split("(").length === url.split(")").length ? url : url.replace(/\(/g, "%28").replace(/\)/g, "%29"));
const LINK = /\[([^[\]]+)\]\((https?:\/\/(?:[^\s()]|\([^\s()]*\))+)\)/g;
export const withoutLinks = (text) => text.replace(LINK, "$1");

const cellsOf = (row) => row.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "").split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
/** HTML tables, as Notion returns them, become pipe tables. */
const pipeTables = (text) => text.replace(/[ \t]*<table\b[^>]*>([\s\S]*?)<\/table>/gi, (_, body) => {
  const rows = [...body.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].map(([, row]) =>
    `| ${[...row.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(([, cell]) => cell.replace(/\s+/g, " ").trim().replace(/(?<!\\)\|/g, "\\|")).join(" | ")} |`);
  if (!rows.length) return "";
  const rule = `|${" --- |".repeat(rows[0].split(/(?<!\\)\|/).length - 2)}`;
  return `\n${[rows[0], rule, ...rows.slice(1)].join("\n")}\n`;
});
const isRule = (line) => line !== undefined && line.includes("-") && /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(line);
const isItem = (line) => /^\s*(?:[-*+•]|\d{1,3}[.)])\s+\S/.test(line);
const isHeading = (line) => /^#{1,6}\s+\S/.test(line) || /^\*\*[^*]+\*\*:?\s*$/.test(line);
const isBreak = (line) => /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line);
const NUMBER = /^[~≈+]?\s*([-−]?\$?\d[\d,]*(?:\.\d+)?)\s*(%|h|min|m|s|ms|GB|MB|K|M|x|d)?$/;
const number = (cell) => {
  const match = NUMBER.exec(cell.trim());
  return match ? Number(match[1].replace(/[$,]/g, "").replace("−", "-")) : null;
};
const unit = (cell) => NUMBER.exec(cell.trim())?.[2] ?? "";

/** Markdown -> { blocks, dropped }. `excluded(text)` says which lines, rows and sections to leave out. */
export function toBlocks(markdown, { excluded = () => false } = {}) {
  const lines = pipeTables(markdown.replace(/\r\n?/g, "\n").replace(/<!--[\s\S]*?-->/g, "")).split("\n");
  const root = { level: 0, title: "", blocks: [], drop: false };
  const stack = [root];
  const ids = new Map();
  let dropped = 0;
  let leadOut = false; // the line before was left out and introduced ("…:") what comes next
  const top = () => stack.at(-1);
  const add = (block, raw) => {
    if (top().drop || excluded(raw)) { dropped += 1; return; }
    top().blocks.push(block);
  };
  const idFor = (title) => {
    const base = `s-${title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "part"}`;
    const n = (ids.get(base) ?? 0) + 1;
    ids.set(base, n);
    return n === 1 ? base : `${base}--${n}`;
  };
  const open = (level, raw) => {
    while (stack.length > 1 && top().level >= level) stack.pop();
    const drop = top().drop || excluded(raw);
    if (drop) dropped += 1;
    const title = withoutLinks(inline(raw)).replace(/:$/, "") || "Part";
    // Deeper than Diffpanel nests: the heading becomes a line of text in the section it is in.
    if (stack.length > MAX_DEPTH && !drop) { top().blocks.push({ type: "text", text: title }); return; }
    const section = { type: "section", id: idFor(title), title, blocks: [] };
    if (!drop) top().blocks.push(section);
    stack.push({ level, title, blocks: section.blocks, drop });
  };

  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    if (!line.trim() || isBreak(line)) { i += 1; continue; }
    const skip = leadOut;
    leadOut = false;
    const fence = /^\s*(```+|~~~+)/.exec(line);
    if (fence) {
      const code = [];
      for (i += 1; i < lines.length && !lines[i].trim().startsWith(fence[1]); i++) if (lines[i].trim()) code.push(lines[i].trimEnd());
      i += 1;
      const items = code.filter((text) => !skip && !excluded(text)).map((text) => ({ text }));
      dropped += code.length - items.length;
      if (items.length) add({ type: "list", style: "bullets", items }, "");
      continue;
    }
    if (isHeading(line)) {
      const hash = line.match(/^(#+)\s+(.*?)(?:\s+#+)?\s*$/); // isHeading allows one to six
      // A line that is only bold text is a heading below any "#" heading.
      open(hash ? hash[1].length : 7, hash ? hash[2] : line.trim());
      i += 1;
      continue;
    }
    if (line.includes("|") && isRule(lines[i + 1])) {
      const header = cellsOf(line).map((cell) => withoutLinks(inline(cell)) || " ");
      const rows = [], more = [];
      for (i += 2; i < lines.length && lines[i].trim() && lines[i].includes("|"); i++) {
        if (skip || excluded(lines[i])) { dropped += 1; continue; }
        const raw = cellsOf(lines[i]).map(inline);
        // Diffpanel wants one cell per column: fold extra cells into the last one, fill missing ones.
        const cells = raw.length > header.length ? [...raw.slice(0, header.length - 1), raw.slice(header.length - 1).join(" | ")] : [...raw, ...Array(header.length - raw.length).fill("")];
        const links = [...cells.join("\n").matchAll(LINK)].map(([, text, url]) => ({ text, url })).filter((l, n, all) => all.findIndex((o) => o.url === l.url) === n);
        rows.push({ cells: cells.map(withoutLinks), ...(links.length ? { link: { url: links[0].url } } : {}) });
        if (links.length > 1) more.push({ text: `${withoutLinks(cells[0]) || `Row ${rows.length}`}: ${links.map((l) => `[${l.text}](${l.url})`).join(", ")}` });
      }
      if (skip) continue;
      const numeric = header.map((_, c) => rows.length > 0 && new Set(rows.map((r) => r.cells[c]).filter((cell) => number(cell)).map(unit)).size <= 1 && rows.some((r) => number(r.cells[c]) !== null) && rows.every((r) => number(r.cells[c]) !== null || /^(?:|[-–—]|n\/a|\?)$/i.test(r.cells[c])));
      if (numeric.some(Boolean)) for (const row of rows) row.sort = row.cells.map((cell, c) => (numeric[c] ? number(cell) : null));
      // A short lead-in line ("Runs per repository:") names the table; else the heading does.
      const before = top().blocks.at(-1);
      const named = !top().drop && before?.type === "text" && before.text.endsWith(":") && before.text.length <= 100;
      const title = named ? withoutLinks(top().blocks.pop().text).slice(0, -1) : top().title || "Table";
      add({
        type: "table", title,
        columns: header.map((text, c) => ({ label: text.trim() || (c === 0 ? "Item" : "Value"), sort: numeric[c] ? "number" : "text", ...(numeric[c] ? { align: "right" } : {}) })),
        rows, ...(rows.length > 12 ? { filter: true } : {}),
      }, header.join(" "));
      const list = { type: "list", style: "bullets", items: more };
      if (more.length && stack.length > MAX_DEPTH) add(list, title); // no deeper section fits here
      else if (more.length) add({ type: "section", id: idFor(`${title} links`), title: `${title}: all links`, collapsed: true, blocks: [list] }, title);
      continue;
    }
    if (isItem(line)) {
      const items = [];
      const base = /^\s*/.exec(line)[0].length;
      while (i < lines.length) {
        if (!lines[i].trim()) {
          // A blank line ends the list unless the next line is another item or an indented continuation.
          if (lines[i + 1] !== undefined && (isItem(lines[i + 1]) || /^\s{2,}\S/.test(lines[i + 1])) && !isBreak(lines[i + 1])) { i += 1; continue; }
          break;
        }
        if (isItem(lines[i]) && !isBreak(lines[i])) {
          const [, indent, mark, text] = /^(\s*)([-*+•]|\d{1,3}[.)])\s+(.*)$/.exec(lines[i]);
          items.push({ indent: indent.length, nested: indent.length > base + 1, mark: /\d/.test(mark) ? `${mark} ` : "", raw: text });
        } else if (/^\s*(?:```|~~~)/.test(lines[i]) || isHeading(lines[i]) || (lines[i].includes("|") && isRule(lines[i + 1]))) break;
        else if (/^\s/.test(lines[i])) items.at(-1).raw += ` ${lines[i].trim()}`;
        else break; // an unindented line after a list is its own paragraph in these reports
        i += 1;
      }
      // A left-out item takes its nested lines with it.
      const kept = [];
      let under = Infinity; // the indent of the item that was left out
      for (const item of items) {
        if (item.indent <= under) under = excluded(item.raw) ? item.indent : Infinity;
        if (skip || under !== Infinity) { dropped += 1; continue; }
        const box = /^\[([ xX])\]\s+/.exec(item.raw);
        const text = inline(box ? item.raw.slice(box[0].length) : item.raw);
        if (text) kept.push({ text: `${item.nested ? "↳ " : ""}${item.mark}${box ? (box[1] === " " ? "☐ " : "☑ ") : ""}${text}` });
      }
      if (kept.length) add({ type: "list", style: "bullets", items: kept }, "");
      continue;
    }
    // Pieces of one wrapped statement are kept or left out together.
    const pieces = [[]];
    while (i < lines.length && lines[i].trim() && !isBreak(lines[i]) && !isItem(lines[i]) && !isHeading(lines[i]) && !/^\s*(?:```|~~~)/.test(lines[i]) && !(lines[i].includes("|") && isRule(lines[i + 1]))) {
      const next = lines[i].replace(/^\s*>\s?/, "").trim();
      // Reports put one statement per line: keep them apart, and join only what was wrapped mid-sentence.
      const last = pieces.at(-1).at(-1);
      if (last && (/[.:!?)]$/.test(last) || next.startsWith("**"))) break;
      if (last?.length > 110) pieces.push([]);
      pieces.at(-1).push(next);
      i += 1;
    }
    const whole = pieces.flat().join(" ");
    leadOut = (excluded(whole) || (skip && /^[^.]{0,100}:$/.test(whole))) && whole.endsWith(":");
    for (const piece of pieces) {
      const text = inline(piece.join(" "));
      if (text) add({ type: "text", text }, whole);
    }
  }

  // A heading with nothing under it stays readable as a line of text.
  const tidy = (blocks) => blocks.flatMap((block) => {
    if (block.type !== "section") return [block];
    block.blocks = tidy(block.blocks);
    return block.blocks.length ? [block] : [{ type: "text", text: block.title }];
  });
  return { blocks: tidy(root.blocks), dropped };
}
