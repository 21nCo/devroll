import assert from "node:assert/strict";
import { test } from "node:test";
import { inline, redact, toBlocks } from "./markdown.mjs";
import { buildRequest, itemText, periodDate, publish, pagesByDay } from "./publish-report.mjs";

const at = "2026-12-25T00:00:00.000Z";
const build = (markdown, more = {}) => buildRequest({ slug: "ci-health", markdown, date: "2026-12-21", at, ...more });
const fake = (stored = null) => {
  const calls = [];
  return { calls, get stored() { return stored; }, read: async () => stored, publish: async (request) => { calls.push(request); stored = { request, decisions: { state: "open" }, url: "http://x/r" }; return { url: "http://x/r" }; } };
};

test("inline text keeps http links and drops the marks", () => {
  assert.equal(inline("**A** `b_c` [d [e]](https://x.test/a_(b)) and [f](item:12), *g*, snake_case_name"), "A b_c [d (e)](https://x.test/a_(b)) and f (item 12), g, snake_case_name");
  assert.equal(inline("see https://x.test/a_b_c."), "see [x.test/a_b_c](https://x.test/a_b_c).");
  assert.equal(inline("[**bold** `code`](https://x.test/1)"), "[bold code](https://x.test/1)");
});

test("headings nest, tables sort, lists keep continuations", () => {
  const { blocks } = toBlocks("# T\n\nIntro\n\n## A\n| Name | Runs |\n|---|--:|\n| [x](https://x.test) and [y](https://y.test) | 1,200 |\n| z | 3 |\n\n- one\n  more\n  - two\n1. three\n");
  const a = blocks[0].blocks[1];
  assert.equal(a.title, "A");
  assert.deepEqual(a.blocks[0].rows[0], { cells: ["x and y", "1,200"], link: { url: "https://x.test" }, sort: [null, 1200] });
  assert.equal(a.blocks[1].blocks[0].items[0].text, "x and y: [x](https://x.test), [y](https://y.test)");
  assert.deepEqual(a.blocks[2].items.map((i) => i.text), ["one more", "↳ two", "1. three"]);
});

test("one statement per line stays apart, a wrapped sentence is joined", () => {
  const { blocks } = toBlocks("**Head:** done.\n**Next:** more\nof it\n\n- a\nAfter the list");
  assert.deepEqual(blocks.map((b) => b.text ?? b.items[0].text), ["Head: done.", "Next: more of it", "a", "After the list"]);
});

test("HTML tables read like pipe tables", () => {
  const { blocks } = toBlocks('Costs\n<table header-row="true">\n<tr>\n<td>A</td>\n<td>B</td>\n</tr>\n<tr>\n<td>x|y</td>\n<td>\\$5</td>\n</tr>\n</table>\nafter');
  assert.deepEqual(blocks.map((b) => b.type), ["text", "table", "text"]);
  assert.deepEqual(blocks[1].rows[0].cells, ["x|y", "$5"]);
});

test("excluded subjects go with their section, row and nested lines; the rest stays", () => {
  const word = "Ser" + "ro";
  const { request, dropped } = build(`## ${word} cost\nsecret plan\n### Sub\nmore\n## Fine\n- ok\n- ${word} line\n  - nested under it\n- KEY-7 line\n\n| A |\n|---|\n| ${word} |\n| kept |\n`, { exclude: ["\\bKEY-\\d+"] });
  const text = JSON.stringify(request);
  for (const gone of [word, "secret plan", "more", "nested under", "KEY-7"]) assert.ok(!text.includes(gone), gone);
  assert.ok(text.includes("kept") && text.includes("Fine"));
  assert.ok(dropped >= 6);
  assert.throws(() => build("Hello there", { link: `https://x.test/${word}` }), { code: "excluded_subject" });
});

test("secret-like values are blanked", () => {
  const value = "ghp_" + "a1".repeat(12);
  const { text, removed } = redact(`x ${value} y, api_key: ${"q".repeat(20)}`);
  assert.equal(removed, 2);
  assert.ok(!text.includes(value));
});

test("periods", () => {
  assert.equal(periodDate("monday", "2026-12-27"), "2026-12-21");
  assert.equal(periodDate("monday", "2026-12-28"), "2026-12-28");
  assert.equal(periodDate("saturday", "2026-12-25"), "2026-12-19");
  assert.equal(periodDate("sunday", "2026-12-28"), "2026-12-27");
  assert.equal(periodDate("month", "2027-01-01"), "2027-01-01");
});

test("pages by day: the id of the period, nothing before the start date", () => {
  const list = { since: "2026-12-26", notReports: ["x"], routines: { ci: { title: "CI", period: "monday", automations: ["CI (Mon)"] }, ex: { title: "Ex", period: "day", automations: [], reviewId: "extraction-<date>", otherMac: true } } };
  const out = pagesByDay(list, ["ci-2026-12-28"], "2026-12-28", 4);
  assert.deepEqual(out.routines.ci.pages, { "2026-12-28": { id: "ci-2026-12-28", exists: true }, "2026-12-27": { id: "ci-2026-12-21", exists: false }, "2026-12-26": { id: "ci-2026-12-21", exists: false } });
  assert.equal(out.routines.ex.pages["2026-12-27"].id, "extraction-2026-12-27");
  assert.deepEqual([out.routines.ex.otherMac, out.routines.ci.otherMac, out.notReports], [true, false, ["x"]]);
});

test("publish: new, same again, corrected, submitted", async () => {
  const lib = fake();
  assert.equal((await publish(build("One line of text").request, lib)).status, "published");
  assert.equal((await publish(build("One line of text", { at: "2026-12-26T00:00:00.000Z" }).request, lib)).status, "unchanged");
  const second = await publish(build("Another line").request, lib);
  assert.deepEqual([second.status, second.revision, lib.calls.length], ["published", 2, 2]);
  lib.stored.decisions.state = "submitted";
  assert.equal((await publish(build("Third line").request, lib)).status, "submitted");
  assert.equal(lib.calls.length, 2);
});

test("a lost answer is not sent again, and a wrong read-back is an error", async () => {
  let sent = 0;
  await assert.rejects(publish(build("Text").request, { read: async () => null, publish: async () => { sent += 1; throw new Error("lost"); } }), /lost/);
  assert.equal(sent, 1);
  await assert.rejects(publish(build("Text").request, { read: async () => null, publish: async () => ({ url: "u" }) }), { code: "read_back_mismatch" });
});

test("the report on an item is its longest text without the question", () => {
  assert.equal(itemText({ item: { description: "short" }, events: [{ data: { text: "a long report\n\nRead?", ask: { context: "a long report" } } }, {}] }), "a long report");
});
