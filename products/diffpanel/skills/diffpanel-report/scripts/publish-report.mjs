#!/usr/bin/env node
// The one shared step with which a routine also publishes its finished report to the owner's Diffpanel:
// Markdown report -> review request -> publish -> read back -> one JSON line with the link.
//
//   publish-report.mjs --routine <slug> --file <report.md> [--link <url>] [--date YYYY-MM-DD]
//                      [--at <ISO time>] [--status success|partial|failed] [--summary <text>] [--dry-run <out.json>]
//   publish-report.mjs --routine <slug> --item <n>            the report is the text of the bot's own Orca item
//   publish-report.mjs --routine daily-wrap-up-peer --peer-config <daily-wrap-up config> [--wait-minutes 20]
//                      the other Mac's wrap-up, read from its Orca item: today's, and the two days before if missing
//   publish-report.mjs --routine benchmark-harvest --peer-config <daily-wrap-up config>
//                      this period's report of a routine on the other Mac, from the comment on its item (`otherMacItem`)
//   publish-report.mjs --pages <days>    prints the list of routines and, for each of the last days, whether the page
//                      a run of that day belongs to exists (Pulse reads this). Fails with exit 1 if Diffpanel is unreadable.
//
// Fail-open: exit 0 whatever happens (2 only for wrong arguments). `message` is the line for the run log.
// One review per routine and period, `<slug>-<date>`: the same report again changes nothing, a changed one is the
// next revision. Publishes only on the host whose own Orca runs the coordinator bot. Leaves out lines about
// excluded subjects and blanks secrets. Routines and their periods: references/routines.json.
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { inline, redact, toBlocks, withoutLinks } from "./markdown.mjs";

export const DIFFPANEL_PACKAGE = "diffpanel@0.0.6"; // used only when no installed Diffpanel is found
const COORDINATOR_BOT = "5b3f2805-53a5-4dce-9b0a-120727a9a97c";
const LIST = JSON.parse(readFileSync(new URL("../references/routines.json", import.meta.url), "utf8"));
const ROUTINES = LIST.routines;
const CONFIG = join(homedir(), ".config", "diffpanel-report", "config.json"); // { "exclude": [regex], "command": [..] }
const LOG = join(homedir(), ".local", "state", "diffpanel-report", "published.jsonl");
const run = promisify(execFile);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------- dates (Asia/Kolkata) ----------
export const dayOf = (time) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(time));
const shift = (day, days) => new Date(Date.parse(`${day}T00:00:00Z`) + days * 864e5).toISOString().slice(0, 10);
/** The date a run belongs to: its day, the Monday/Saturday/Sunday on or before it, or the 1st of its month. */
export function periodDate(period, day) {
  if (period === "month") return `${day.slice(0, 8)}01`;
  const start = { sunday: 0, monday: 1, saturday: 6 }[period];
  return start === undefined ? day : shift(day, -((new Date(`${day}T00:00:00Z`).getUTCDay() - start + 7) % 7));
}
const shortDate = (day) => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric" }).format(new Date(`${day}T00:00:00Z`));

/** The list in references/routines.json, with the page each of the last `count` days belongs to and whether it exists. */
export function pagesByDay(list, reviewIds, today, count) {
  const have = new Set(reviewIds);
  const days = Array.from({ length: count }, (_, i) => shift(today, -i)).filter((day) => day >= list.since);
  return {
    notReports: list.notReports,
    routines: Object.fromEntries(Object.entries(list.routines).map(([slug, r]) => [slug, {
      title: r.title, automations: r.automations, otherMac: Boolean(r.otherMac),
      pages: Object.fromEntries(days.map((day) => {
        const id = (r.reviewId ?? `${slug}-<date>`).replace("<date>", periodDate(r.period, day));
        return [day, { id, exists: have.has(id) }];
      })),
    }])),
  };
}

// ---------- the request ----------
export function buildRequest({ slug, markdown, date, at, status = "success", link, summary, exclude = [] }) {
  if (link && redact(link).removed) link = undefined; // a signed link is a secret
  const routine = ROUTINES[slug];
  const patterns = [/serro/i, ...exclude.map((source) => new RegExp(source, "i"))];
  const excluded = (text) => patterns.some((pattern) => pattern.test(text));
  const clean = redact(markdown);
  const { blocks, dropped } = toBlocks(clean.text, { excluded });
  if (!blocks.length) return { empty: true, dropped };
  const firstText = (list) => { for (const b of list) { const t = b.type === "text" && b.text.length > 40 ? b.text : b.type === "section" ? firstText(b.blocks) : null; if (t) return t; } return null; };
  const lead = withoutLinks(summary ? inline(redact(summary).text) : firstText(blocks) ?? `${routine.title} report.`);
  const short = lead.length <= 280 ? lead : `${lead.slice(0, 280).replace(/\s+\S*$/, "")}…`;
  const title = `${routine.title}, ${shortDate(date)}`;
  const notes = [
    ...(dropped ? [`${dropped} ${dropped === 1 ? "line is" : "lines are"} only in the routine's own delivery, not here.`] : []),
    ...(clean.removed ? [`${clean.removed} secret-like ${clean.removed === 1 ? "value was" : "values were"} removed.`] : []),
  ];
  const request = {
    schema: "diffpanel.review/1",
    reviewId: `${slug}-${date}`,
    revision: 1,
    title,
    ask: "A report to read. Nothing to decide here.",
    requestedBy: { agent: `${routine.title} routine` },
    createdAt: at,
    ...(link ? { origin: { kind: "url", label: "Full report", title, url: link } } : {}),
    groups: [{ id: "reports", title: "Report" }],
    items: [{
      id: slug,
      type: "report",
      group: "reports",
      title,
      summary: short,
      report: {
        source: `${routine.title} routine`,
        icon: routine.icon,
        run: { at, status },
        series: { id: slug, title: routine.title },
        instanceDate: date,
        blocks: [
          ...blocks,
          ...(notes.length ? [{ type: "text", text: notes.join(" ") }] : []),
          ...(link ? [{ type: "link", label: "Full report in the archive", url: link }] : []),
        ],
      },
    }],
  };
  // The last guard: nothing excluded may be anywhere in what is published, titles and links included.
  if (excluded(JSON.stringify(request))) throw Object.assign(new Error("an excluded subject is still in the request"), { code: "excluded_subject" });
  return { request, dropped, removed: clean.removed };
}

// ---------- publishing ----------
const sorted = (v) => (Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);
/** Diffpanel's own fingerprint of a stored request: SHA-256 of its JSON with sorted keys. */
export const snapshot = (request) => createHash("sha256").update(JSON.stringify(sorted(request))).digest("hex");
/** The same report as if it had run at `at`: a re-run at another time is not another report. */
const ranAt = (request, at, revision) => ({ ...request, revision, createdAt: at, items: request.items.map((item) => ({ ...item, report: { ...item.report, run: { ...item.report.run, at } } })) });

/** publisher.read(id) -> null | { revision, snapshot, state, createdAt, decisionItems, url }, publisher.publish(request) -> { url }. */
export async function publish(request, publisher) {
  const { reviewId } = request;
  for (let attempt = 1; ; attempt++) {
    const prior = await publisher.read(reviewId);
    if (prior?.snapshot === (prior && snapshot(ranAt(request, prior.createdAt, prior.revision)))) return { status: "unchanged", reviewId, revision: prior.revision, url: prior.url };
    if (prior?.state === "submitted") return { status: "submitted", reviewId, revision: prior.revision, url: prior.url };
    if (prior?.decisionItems) return { status: "skipped", reviewId, url: prior.url, reason: `${prior.url} holds decisions and is not replaced` };
    const next = { ...request, revision: (prior?.revision ?? 0) + 1 };
    try {
      const { url } = await publisher.publish(next);
      const stored = await publisher.read(reviewId);
      if (stored?.snapshot !== snapshot(next)) {
        throw Object.assign(new Error("the stored report differs from the one sent"), { code: "read_back_mismatch" });
      }
      return { status: "published", reviewId, revision: next.revision, url };
    } catch (error) {
      // Someone published or submitted between the read and the write: read again, once.
      if (attempt > 1 || !["revision_not_newer", "review_submitted"].includes(error.code)) throw error;
    }
  }
}

function findCommand(configured) {
  if (configured?.length) return [configured].flat().map((p) => (p.startsWith("~/") ? join(homedir(), p.slice(2)) : p));
  const onPath = (process.env.PATH ?? "").split(":").filter(Boolean).map((dir) => join(dir, "diffpanel")).find((p) => existsSync(p));
  return onPath ? [onPath] : ["npx", "--yes", DIFFPANEL_PACKAGE];
}

/** A publisher over `diffpanel mcp`, the tools an agent uses; it starts the daemon if needed. */
export function diffpanelPublisher([command, ...prefix], { timeoutMs = 60_000 } = {}) {
  let child = null, ready = null, stderr = "", buffer = "", lastId = 0, dead = null;
  const waiting = new Map();
  const die = (why) => {
    dead ??= new Error(`${why}${stderr.trim() ? `: ${stderr.trim().slice(-300)}` : ""}`);
    for (const { reject } of waiting.values()) reject(dead);
    waiting.clear();
  };
  const rpc = (method, params) => new Promise((resolve, reject) => {
    if (dead) return reject(dead);
    const id = ++lastId;
    const timer = setTimeout(() => { waiting.delete(id); reject(new Error(`Diffpanel did not answer ${method} within ${timeoutMs} ms`)); }, timeoutMs);
    waiting.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
  const start = async () => {
    child = spawn(command, [...prefix, "mcp"], { cwd: homedir(), stdio: ["pipe", "pipe", "pipe"] });
    child.on("error", (e) => die(`could not run Diffpanel (${e.message})`));
    child.on("close", (code) => die(`Diffpanel stopped (exit ${code})`));
    child.stdin.on("error", () => {}); // reported by "close"
    child.stderr.on("data", (d) => { stderr = (stderr + d).slice(-2000); });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (data) => {
      buffer += data;
      for (let end; (end = buffer.indexOf("\n")) >= 0;) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        const call = waiting.get(message.id);
        if (!call) continue;
        waiting.delete(message.id);
        if (message.error) call.reject(new Error(message.error.message));
        else call.resolve(message.result);
      }
    });
    await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "diffpanel-report", version: "1" } });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  };
  const tool = async (name, args) => {
    await (ready ??= start());
    const result = await rpc("tools/call", { name, arguments: args });
    if (!result.isError) return result.structuredContent;
    const { code, message, issues } = result.structuredContent?.error ?? {};
    const where = issues?.length ? ` ${JSON.stringify(issues.slice(0, 3))}` : "";
    throw Object.assign(new Error(`${message ?? result.content?.[0]?.text ?? `${name} failed`}${where}`), { code });
  };
  return {
    async read(reviewId) {
      try {
        const { decisions } = await tool("get_decisions", { reviewId });
        const { createdAt, decisionItems, url } = (await tool("list_reviews", { includeArchived: true })).reviews.find((r) => r.reviewId === reviewId);
        return { revision: decisions.revision, snapshot: decisions.snapshot, state: decisions.state, createdAt, decisionItems, url };
      } catch (error) {
        if (error.code === "review_not_found") return null;
        throw error;
      }
    },
    publish: (request) => tool("publish_review", { request }),
    list: async () => (await tool("list_reviews", { includeArchived: true })).reviews.map((r) => r.reviewId),
    close() {
      if (!child) return;
      child.stdin.end();
      setTimeout(() => { child.kill("SIGKILL"); child.stdout.destroy(); child.stderr.destroy(); }, 5_000).unref();
    },
  };
}

// ---------- Orca ----------
async function orca(args) {
  const { stdout } = await run("orca", [...args, "--json"], { timeout: 60_000, maxBuffer: 5e7 });
  return JSON.parse(stdout).result;
}
/** The report on an item is its longest text: the description or one of its comments, without the question asked below it. */
export function itemText({ item, events }) {
  return [item.description, ...events.map((e) => e.data?.ask?.context ?? e.data?.text)].filter((t) => typeof t === "string").sort((a, b) => b.length - a.length)[0] ?? "";
}
async function peerWrapUp({ environment, bot }, day) {
  const { items } = await orca(["bot", "item", "list", "--bot", bot, "--environment", environment, "--all", "--limit", "100"]);
  const found = [];
  for (const { number } of items.filter((i) => /wrap-?up/i.test(i.title) && dayOf(i.createdAt) === day)) {
    const shown = await orca(["bot", "item", "show", String(number), "--environment", environment]);
    found.push({ markdown: itemText(shown), at: new Date(shown.item.createdAt).toISOString() });
  }
  const best = found.sort((a, b) => b.markdown.length - a.markdown.length)[0];
  return best?.markdown.length > 200 ? best : null;
}

/** The newest comment since `date` that is a whole report: it starts with a "# " title. */
export function itemReport({ events }, date) {
  const found = events.filter((e) => e.kind === "commented" && /^\s*# \S/.test(e.data?.text ?? "") && dayOf(e.at) >= date).at(-1);
  return found ? { markdown: found.data.text, at: new Date(found.at).toISOString() } : null;
}

const reason = (error) => redact(`${error.code ? `${error.code}: ` : ""}${String(error.message ?? error).replace(/\s+/g, " ")}`).text.slice(0, 400);
const say = (r) => ({
  published: `Diffpanel: ${r.url}`,
  unchanged: `Diffpanel: ${r.url} (already there)`,
  submitted: `Diffpanel: not updated, ${r.reviewId} is already submitted: ${r.url}`,
  skipped: `Diffpanel: skipped, ${r.reason}`,
  failed: `Diffpanel: NOT published (${r.error})`,
}[r.status]);

async function main(argv) {
  let args;
  try {
    ({ values: args } = parseArgs({ args: argv, options: Object.fromEntries(["routine", "file", "item", "peer-config", "wait-minutes", "link", "date", "at", "status", "summary", "dry-run", "pages"].map((name) => [name, { type: "string" }])) }));
    if (args.pages && !/^[1-9]\d?$/.test(args.pages)) throw new Error("--pages must be a number of days, 1 to 99");
    if (!args.pages && !ROUTINES[args.routine]) throw new Error(`--routine must be one of: ${Object.keys(ROUTINES).join(", ")}`);
    if (!args.pages && [args.file, args.item, args["peer-config"]].filter(Boolean).length !== 1) throw new Error("give exactly one of --file, --item and --peer-config");
    if (args.date && !/^\d{4}-\d{2}-\d{2}$/.test(args.date)) throw new Error("--date must be YYYY-MM-DD");
    args.status = { silent: "success" }[args.status?.toLowerCase()] ?? args.status?.toLowerCase(); // as routines log it
    if (args.status && !["success", "partial", "failed"].includes(args.status)) throw new Error("--status must be success, partial, failed or silent");
  } catch (error) {
    console.error(error.message);
    return 2;
  }
  if (args.pages) {
    const config = existsSync(CONFIG) ? JSON.parse(readFileSync(CONFIG, "utf8")) : {};
    const reader = diffpanelPublisher(findCommand(config.command));
    try {
      console.log(JSON.stringify(pagesByDay(LIST, await reader.list(), dayOf(Date.now()), Number(args.pages))));
      return 0;
    } catch (error) {
      console.error(reason(error));
      return 1;
    } finally {
      reader.close();
    }
  }
  const slug = args.routine;
  const results = [];
  let publisher = null;
  const one = async (load) => {
    let result;
    try {
      const { markdown, at, date } = await load();
      const config = existsSync(CONFIG) ? JSON.parse(readFileSync(CONFIG, "utf8")) : {};
      const link = args.link && /^https?:\/\/\S+$/.test(args.link) ? args.link : undefined;
      const built = buildRequest({ slug, markdown, date, at, status: args.status, link, summary: args.summary, exclude: config.exclude });
      if (built.empty) result = { status: "skipped", reason: "the report has nothing to show here" };
      else if (args["dry-run"]) { writeFileSync(args["dry-run"], JSON.stringify(built.request, null, 2)); result = { status: "skipped", reason: `dry run, request in ${args["dry-run"]}` }; }
      else result = await publish(built.request, publisher ??= diffpanelPublisher(findCommand(config.command)));
      result = { ...result, leftOut: built.dropped };
    } catch (error) {
      result = { status: "failed", error: reason(error) };
    }
    results.push(result);
  };
  try {
    const { bots } = await orca(["bot", "list"]);
    const local = bots.some((bot) => bot.id === COORDINATOR_BOT && !bot.server);
    if (!local) results.push({ status: "skipped", reason: "the coordinator host publishes" });
    else if (args["peer-config"]) {
      const peer = JSON.parse(readFileSync(args["peer-config"].replace(/^~(?=\/)/, homedir()), "utf8")).approvedWork?.paired?.[0];
      const number = ROUTINES[slug].otherMacItem;
      if (!peer) results.push({ status: "skipped", reason: "no paired host in the config" });
      else if (number) {
        const date = args.date ?? periodDate(ROUTINES[slug].period, dayOf(Date.now()));
        const found = itemReport(await orca(["bot", "item", "show", String(number), "--environment", peer.environment]), date);
        if (found) await one(async () => ({ ...found, date }));
        else results.push({ status: "skipped", reason: `no report since ${date} on the other Mac` });
      }
      else {
        const today = args.date ?? dayOf(Date.now());
        const deadline = Date.now() + Number(args["wait-minutes"] ?? 0) * 60_000;
        for (const day of args.date ? [today] : [shift(today, -2), shift(today, -1), today]) {
          await one(async () => {
            for (;;) {
              const found = await peerWrapUp(peer, day);
              if (found) return { ...found, date: day };
              if (day !== today || Date.now() >= deadline) throw new Error(`no wrap-up of ${day} on the other Mac`);
              await sleep(Math.min(30_000, Math.max(0, deadline - Date.now())));
            }
          });
        }
      }
    } else {
      await one(async () => {
        const shown = args.item ? await orca(["bot", "item", "show", args.item]) : null;
        const at = new Date(args.at ?? shown?.item.createdAt ?? Date.now()).toISOString();
        return { markdown: shown ? itemText(shown) : readFileSync(args.file, "utf8"), at, date: args.date ?? periodDate(ROUTINES[slug].period, dayOf(at)) };
      });
    }
  } catch (error) {
    results.push({ status: "failed", error: reason(error) });
  } finally {
    publisher?.close();
  }
  const last = results.at(-1);
  const output = { routine: slug, ...last, message: results.map(say).join(" | "), ...(results.length > 1 ? { results } : {}) };
  if (!args["dry-run"]) {
    try {
      mkdirSync(join(LOG, ".."), { recursive: true });
      appendFileSync(LOG, `${JSON.stringify({ time: new Date().toISOString(), ...output })}\n`);
    } catch { /* the caller's run log is the record that counts */ }
  }
  console.log(JSON.stringify(output));
  return 0;
}

// realpath: a temp folder reached through a symlink must still run main().
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
