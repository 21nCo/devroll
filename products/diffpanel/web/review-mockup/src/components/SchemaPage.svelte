<script lang="ts">
  // The report schema, documented for any agent or tool that wants Diffpanel to render its report.
  // Types: src/lib/schema.ts (Report, Block, Link, Bundle). Examples: src/fixtures/monday-review.json (a bundle)
  // and src/fixtures/vite-week.json (a standalone report).
  const BLOCKS: [string, string, string][] = [
    ["text", "text", "A paragraph. Inline links: [label](r:<item>), [label](r:<item>#<anchor>) or [label](https://…)."],
    ["stats", "items[]: Stat", "Headline tiles. Stat: label, value, delta {text, dir up|down|flat, good?}, note, tone, link. The first stat is the report's glance on cards and list rows unless the report sets glance."],
    ["list", "style bullets|changes|attention, title?, items[]: {id?, text, dir?, good?, tone?, link?}, empty?", "changes draws trend marks; attention lines count on the report's card, and with an id the owner can ask for a decision on one."],
    ["chart, kind bar", "title, series[]: {label, value, prev?, tone?, link?}, unit?, note?", "Horizontal bars; prev draws last period's bar behind."],
    ["chart, kind line", "title, x[], series[]: {label, values[], tone?}", "One line per series over the x labels."],
    ["chart, kind stacked", "title, categories[], series[]: {label, values[], tone?}", "Stacked columns, one per category, with totals."],
    ["chart, kind timeline", "title, day?, from, to (HH:MM), rows[]: {label, time, status success|partial|failed|held, link?}", "When things ran in a day; rows open what they link to."],
    ["chart, kind graph", "title, nodes[]: {id, label, sub?, tone?, link?}, edges[]: {from, to}", "Left-to-right graph laid out by depth from its roots."],
    ["table", "title, columns[]: {label, align?, sort? text|number}, rows[]: {id?, cells[], sort?[], tone?, link?}, filter?, note?", "Sortable columns; filter adds a filter box. A row with a link opens it; a row id is a deep-link anchor."],
    ["checklist", "title, items[]: {text, done, note?, link?}", "Done count in the title."],
    ["section", "id, title, collapsed?, note?, blocks[]", "Collapsible (a details element, so it folds in exports too). Its id is an anchor."],
    ["columns", "blocks[]", "Lays its blocks side by side, wrapping on narrow screens."],
    ["report", "to, note?", "A card for another report in the same review: glance, what to look at; opens it in place."],
    ["decision", "item", "A decision item of the same review, decided right here with its buttons and comment."],
    ["link, code, diff, diagram, issues", "as in decision items' evidence", "Every evidence block works inside a report."],
  ];
  const example = `{
  "schema": "diffpanel.review/1",
  "reviewId": "weekly-2026-12-14",
  "title": "Monday review, 7 to 14 December",
  "bundle": { "title": "Monday review", "main": "pulse", "period": "7 to 14 Dec" },
  "items": [
    { "id": "pulse", "type": "report", "title": "Pulse weekly",
      "report": { "source": "Pulse weekly", "run": { "at": "2026-12-14T05:16:00Z", "status": "success" },
        "blocks": [
          { "type": "text", "text": "The [loop review didn't run](r:loop-review)." },
          { "type": "stats", "items": [{ "label": "PRs merged", "value": "547" }] },
          { "type": "section", "id": "decide", "title": "Needs your decision",
            "blocks": [{ "type": "decision", "item": "rerun-loop-review" }] },
          { "type": "report", "to": "loop-review" } ] } },
    { "id": "loop-review", "type": "report", "title": "Weekly loop review",
      "report": { "source": "Weekly loop review", "parent": "pulse",
        "run": { "at": "2026-12-14T01:00:00Z", "status": "held" }, "blocks": [ … ] } },
    { "id": "rerun-loop-review", "title": "Run this week's loop review now", "fromReport": "loop-review",
      "actions": [ … 2 to 5 … ], "recommended": "run", "summary": "…", "evidence": [], "basis": [] }
  ]
}`;
</script>

<div class="doc">
  <section class="intro">
    <h1>Report schema</h1>
    <p class="sm muted">How any agent or tool sends Diffpanel an interactive report. Nothing in it is specific to one routine: a report is a list of generic blocks, a set of reports is a bundle, and links tie them together. The Monday review and the Vite digest in this mockup are both built only from this. Types: <code>src/lib/schema.ts</code>.</p>
  </section>

  <section class="card">
    <h2>Documents</h2>
    <ul class="fields sm">
      <li><b>Review</b> (<code>diffpanel.review/1</code>): <code>items[]</code> mixes report items (<code>type: "report"</code>) and decision items (the default, 2–5 actions). Only decision items count as open or decided.</li>
      <li><b>Report item</b>: <code>id</code>, <code>title</code>, <code>summary</code> (one line, used in lists and the Notion summary), and <code>report</code>: <code>source</code> (what produced it), <code>icon?</code>, <code>run?</code> {"{"}at, status, note?, previous?{"}"}, <code>parent?</code>, <code>glance?</code> (a Stat), <code>blocks[]</code>.</li>
      <li><b>Bundle</b>: <code>bundle: {"{"}title, main, period?{"}"}</code> on the review makes its reports one set. <code>main</code> is the entry report; each other report names its <code>parent</code>, and breadcrumbs follow that chain. A decision item names the report that raised it in <code>fromReport</code>.</li>
      <li><b>Standalone report</b>: a review with one report item and no bundle. It has nothing to submit; reading it is the receipt.</li>
    </ul>
  </section>

  <section class="card">
    <h2>Blocks</h2>
    <table class="sm">
      <thead><tr><th>Type</th><th>Fields</th><th>Notes</th></tr></thead>
      <tbody>{#each BLOCKS as [t, f, n]}<tr><td><code>{t}</code></td><td class="mono xs">{f}</td><td>{n}</td></tr>{/each}</tbody>
    </table>
    <p class="xs muted">Every block may carry an <code>id</code>; ids are anchors for deep links. Tones: danger, warn, info, ok, neutral.</p>
  </section>

  <section class="grid2">
    <div class="card">
      <h2>Links</h2>
      <ul class="fields sm">
        <li><code>{"{"} to, at?, url? {"}"}</code>: <code>to</code> is an item id in the same review (a report or a decision), <code>at</code> an anchor inside it (a section, table row or list line id), <code>url</code> leaves Diffpanel.</li>
        <li>Anywhere a block takes <code>link</code>: stat tiles, list lines, bars, table rows, timeline rows, graph nodes, checklist items. In text: <code>[label](r:loop-review#accounts)</code>.</li>
        <li>In Diffpanel a link opens in place with a breadcrumb and a Back chip, and is a deep link: <code>#/&lt;review&gt;/r/&lt;item&gt;/a/&lt;anchor&gt;</code>.</li>
        <li>In an HTML export the same link is an in-page anchor, <code>#r-&lt;item&gt;--&lt;anchor&gt;</code>, so links inside a bundle work offline.</li>
      </ul>
    </div>
    <div class="card">
      <h2>Export and backup</h2>
      <ul class="fields sm">
        <li>Scope: one report, or the whole bundle. Output: <code>&lt;reviewId&gt;.html</code> (self-contained: the same renderer, styles and fonts inlined, sortable tables and folding sections without Diffpanel) and <code>&lt;reviewId&gt;.json</code> (the request plus decisions and report receipts).</li>
        <li>Diffpanel writes both files locally and sends the agent an <code>export_ready</code> event with their paths. The agent uploads them to its archive (for 21n: the tron Artifacts row, under Files) and writes a short summary with key numbers and links on the page, then reports <code>backup_status</code> per step: exported, uploaded, summary written, or failed with a reason.</li>
        <li>Backup runs when the review is submitted, or on demand from Export. Diffpanel never writes to Notion itself.</li>
      </ul>
    </div>
  </section>

  <section class="card">
    <h2>Example: a small bundle</h2>
    <pre>{example}</pre>
  </section>
</div>

<style>
  .doc { display: grid; gap: 16px; padding: 22px 28px 40px; max-width: 1180px; }
  h1 { font-size: 22px; }
  h2 { font-size: 15px; margin-bottom: 8px; }
  .intro { display: grid; gap: 6px; max-width: 860px; }
  .card { padding: 14px 16px; border: 1px solid var(--dp-border); border-radius: 10px; background: var(--dp-card); }
  .grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
  .fields { margin: 0; padding-left: 18px; display: grid; gap: 6px; }
  .fields b { font-weight: 500; }
  table { width: 100%; border-collapse: collapse; }
  th { text-align: left; font-weight: 500; color: var(--dp-muted); padding: 6px 8px; border-bottom: 1px solid var(--dp-border); }
  td { padding: 6px 8px; border-bottom: 1px solid var(--dp-border); vertical-align: top; }
  td:first-child { white-space: nowrap; }
  .mono { font-family: var(--dp-mono); color: var(--dp-fg); }
  code { font-family: var(--dp-mono); font-size: 12px; }
  pre { margin: 0; padding: 12px; border-radius: 8px; background: var(--dp-surface); font-size: 11.5px; line-height: 1.5; overflow: auto; }
</style>
