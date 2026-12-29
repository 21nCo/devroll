import { readFile } from "node:fs/promises";

function text(value, empty = "—") {
  if (typeof value !== "string" || !value.trim()) throw new Error("Expected non-empty summary text.");
  const normalized = value.replace(/[\s\p{Cc}]+/gu, " ").replace(/\p{Bidi_Control}/gu, "").trim();
  // Preserve joiners and variation selectors in text that has visible content.
  return normalized.replace(/\p{Default_Ignorable_Code_Point}/gu, "").trim() ? normalized : empty;
}

function list(value) {
  if (!Array.isArray(value)) throw new Error("Expected a list in the export.");
  return value;
}

function firstStats(blocks) {
  for (const block of list(blocks)) {
    if (block.type === "stats") return list(block.items);
    if (block.type === "section" || block.type === "columns") {
      const stats = firstStats(block.blocks);
      if (stats !== undefined) return stats;
    }
  }
}

// Match the Diffpanel report route, including escaped IDs and large item IDs in fragments.
function segment(id) {
  if (typeof id !== "string" || !id) throw new Error("Expected a Diffpanel item ID.");
  if (!id.isWellFormed()) return `~!${encodeURIComponent(JSON.stringify(id))}`;
  return encodeURIComponent(id === "." || id === ".." || id.startsWith("~") ? `~${id}` : id);
}

function reportLink(origin, reviewId, itemId) {
  const review = `/r/${segment(reviewId)}`;
  const item = `/r/${segment(itemId)}`;
  return `${origin}${review}${review.length + item.length > 8 * 1024 ? "#" : ""}${item}`;
}

function summarize(source, origin, screenshots) {
  if (source.schema !== "diffpanel.export/1") throw new Error("Unsupported export schema.");
  const single = source.scope?.kind === "report";
  if (!single && source.scope?.kind !== "review") throw new Error("Unknown export scope.");
  if (single && (source.item?.type !== "report" || source.item.id !== source.scope.itemId)) {
    throw new Error("The report does not match the export scope.");
  }
  if (single && source.receipt != null && source.receipt.itemId !== source.scope.itemId) {
    throw new Error("The report receipt does not match the export scope.");
  }

  const review = single ? source.review : source.request;
  const items = single ? [source.item] : list(review.items);
  const reports = items.filter((item) => item.type === "report");
  const { decisions } = source;
  if (!single && (decisions.reviewId !== review.reviewId || decisions.revision !== review.revision)) {
    throw new Error("The decisions do not match the exported review revision.");
  }
  const recorded = list(single ? decisions.decided : decisions.decisions).length;
  const open = list(decisions.open).length;
  const receipts = single ? (source.receipt == null ? [] : [source.receipt]) : list(decisions.reports ?? []);
  const asks = receipts.reduce((total, receipt) => total + list(receipt.decisionAsked).length, 0);

  const title = single ? text(source.item.title, "Untitled report") : text(review.title, "Untitled review");
  const report = reports.length === 1 ? reports[0].report : undefined;
  const period = review.bundle?.period ?? report?.instanceDate;
  const lines = [title];
  if (period) lines.push(`Period: ${text(period)}`);
  else if (report?.run) lines.push(`Run date: ${text(report.run.at).slice(0, 10)}`);
  lines.push(`Decisions: ${recorded} recorded, ${open} open. Report-line asks: ${asks}.`);
  if (screenshots !== undefined) lines.push(`Screenshots: ${screenshots}`);

  for (const { id, title: reportTitle, report } of reports) {
    const stats = firstStats(report.blocks) ?? (report.glance ? [report.glance] : []);
    const numbers = stats.slice(0, 3).map(({ label, value }) => `${text(label)}: ${text(value)}`);
    lines.push("", text(reportTitle, "Untitled report"), `Report link: ${reportLink(origin, review.reviewId, id)}`, ...numbers);
  }
  return `${lines.join("\n")}\n`;
}

const [file, originInput, ...options] = process.argv.slice(2);
const [flag, count] = options;
const screenshots = options.length === 0 ? undefined : Number(count);
if (!file || !originInput || (screenshots !== undefined &&
    (options.length !== 2 || flag !== "--screenshots" || !/^\d+$/.test(count) || !Number.isSafeInteger(screenshots)))) {
  process.stderr.write("Usage: node build-summary.mjs <export.json> <diffpanel-origin> [--screenshots <count>]\n");
  process.exitCode = 1;
} else {
  try {
    const origin = new URL(originInput);
    if (!["http:", "https:"].includes(origin.protocol) || origin.username || origin.password ||
        origin.pathname !== "/" || origin.search || origin.hash) throw new Error("Expected an HTTP(S) origin.");
    const source = JSON.parse(await readFile(file, "utf8"));
    process.stdout.write(summarize(source, origin.origin, screenshots));
  } catch {
    // Parser and filesystem errors can contain the original file path or export contents.
    process.stderr.write("Could not build a summary from the export JSON and Diffpanel origin.\n");
    process.exitCode = 1;
  }
}
