---
name: diffpanel-report
description: Publish a scheduled routine's weekly or monthly report to Diffpanel as a report item in its own series, add it to that Monday's bundle when it belongs to Monday's set, and attach decision asks where the report needs the owner. Use after a routine produces a report so earlier runs list by date alongside existing delivery.
---

# Diffpanel Report

Publish a scheduled routine's report into the owner's local Diffpanel library as a read-only `report` item in its own series, with optional decision asks where the report asks the owner for a choice.

Never put secrets in a report: no tokens, keys, passwords, connection strings or private credentials, in any field, table cell, link, excerpt or reply. Leave them out or describe where they live.

## Keep existing delivery

Publishing to Diffpanel is additive. Keep the routine's current delivery (Orca item, tron / Notion archive, chat or run log) running unchanged until the owner explicitly asks to retire it.

Fail open: if the Diffpanel MCP tools are missing or publishing fails (for example `daemon_unavailable`), log the error in the run log and still deliver the report the existing way so a Diffpanel error never fails the routine. Diffpanel never posts anywhere; sharing the returned local `url` alongside the routine's update is your job (following any rule that says to ask the owner before posting to a workspace).

## The shared script (use this first)

A report without decisions needs no hand-written request. Run the bundled script once with the finished Markdown report; it needs no Diffpanel tools in the harness:

```bash
D=$(mktemp -d -t diffpanel-report) && python3 -I ~/.hermes/scripts/skillplane_fetch.py diffpanel-report "$D/skill" --workspace 21n >/dev/null \
  && node "$D/skill/scripts/publish-report.mjs" --routine <slug> --file <report.md> [--link <archive URL>] [--status success|partial|failed]; rm -rf "$D"
```

- `--routine` is the series, from `references/routines.json` (title, period, and the scheduled jobs it belongs to). A new report routine gets a row there first.
- `--item <n>` instead of `--file` publishes the text on the bot's own Orca item. `--date YYYY-MM-DD` names the period when it is not the one the run date falls in. `--dry-run <out.json>` writes the request and publishes nothing.
- The script turns the Markdown into sections, lists and sortable tables, leaves out excluded subjects, blanks secret-like values, publishes the review `<slug>-<date>`, reads it back and compares it. The same report again changes nothing; a corrected one becomes the next revision. It publishes only on the coordinator host, where the owner reads Diffpanel.
- It prints one JSON line and always exits 0 (2 for wrong arguments). Put its `message` in the run log (`--checkpoint`, or the output summary). A skip or failure never changes the routine's status or its normal delivery, and is not retried by hand: a lost answer may have been stored.
- A routine on the paired Mac reaches this library in one of two ways, both read through the Orca pairing with `--peer-config ~/.config/daily-wrap-up/config.json`: the wrap-up from its own item there, and a routine with `otherMacItem` from the comment on that item that holds the whole report (it starts with a `# ` title).
- `references/routines.json` is the one list of report routines. Pulse daily reads it through `--pages <days>` and reports a routine that ran without a page as DEGRADED, and also a daily or slower skill routine that is neither a series there nor under `notReports`. `otherMac` marks a series whose job runs on the paired Mac; pages are expected from `since` on.
- The period's Monday bundle (section 3) is not used by the script: every report stands in its own series.

Host settings, optional: `~/.config/diffpanel-report/config.json` with `exclude` (extra patterns to leave out) and `command` (how to run Diffpanel). Every run is also written to `~/.local/state/diffpanel-report/published.jsonl`. Tests: `node --test scripts/publish-report.test.mjs`.

Follow the sections below only when a report asks the owner for a decision or needs charts.

## Prerequisites

The Diffpanel MCP server must be connected (`diffpanel mcp`). Publishing a routine report uses `publish_review`, `list_reviews` and `get_decisions` (plus the decision tools from `diffpanel-review` when the report includes decision asks).

Start from `references/example-request.json`. For the full block reference, open the local `/schema` page served by `diffpanel serve`; for worked multi-report and single-report layouts, reuse `products/diffpanel/examples/reports/monday-bundle.json` and `products/diffpanel/examples/reports/vite-week.json`.

## 1. Series, period and reviewId

Every routine owns one stable series so earlier runs list together by date:

- `report.series`: `{ "id": "<routine-slug>", "title": "<Routine Name>" }`. Pick one stable lowercase slug per routine (for example `ci-health` or `weekly-pulse`) and reuse it on every run. Keep `series.id` short and well-formed Unicode (its URL-encoded form must be at most 1024 characters).
- `report.instanceDate`: the period's date as strict `YYYY-MM-DD` (for example `2026-01-05` for a Monday run or `2026-01-01` for a monthly run). Do not pass a full timestamp; `instanceDate` requires `series`.
- `reviewId`: one stable slug per routine and period: `<series-id>-<instanceDate>` (for example `ci-health-2026-01-05`, then `ci-health-2026-01-12` the next week). Start at `revision: 1`. To update the same period's report, reuse the same `reviewId` with `revision + 1`.
- Uniqueness: the library holds at most one dated instance per `(series.id, instanceDate)` across all reviews. Publishing a second review with the same `series.id` and `instanceDate` fails with `series_instance_conflict`.

## 2. Map the routine report to report blocks

Build one `diffpanel.review/1` request:

- Request header: set `title` (routine name and period), `ask` (one line saying what to read and how many decisions, if any, wait on the owner), `requestedBy.agent`, `createdAt` (ISO-8601 datetime with offset or `Z`), optional `origin` (`orca-item`, `linear-issue`, `github-pr` or `url`) and `context` (reporting window and source notes).
- Report item: add an item with `type: "report"`, a short stable `id` (usually the routine slug), `title`, `summary` (one or two sentences with the headline outcome), `report.source`, optional `report.icon` (`pulse`, `loop`, `robot`, `ci`, `users`, `drift`, `diff` or `report`), `report.run` (`at`, `status` in `success|partial|failed|held`, optional `note` and `previous`), `report.series`, `report.instanceDate` and optional `report.glance` (the headline stat shown on the report's card; defaults to the first stat). Report items must not set `actions`, `recommended`, `recommendationReason` or `comment`.
- Blocks (`report.blocks`, see `/schema` for every field):
  - **Overview**: `text` block; inline links use `[label](r:<item>)`, `[label](r:<item>#<anchor>)` or `[label](https://...)`.
  - **Key numbers**: `stats` block (`label`, `value`, optional `delta` with required `text` and `dir` and optional `good`, `note`, `tone`, `link`).
  - **Period changes and attention items**: `list` blocks with `style: "changes"` (`dir`, `good`) and `style: "attention"` (`tone`, and a stable `id` on each line only when a watcher will handle **Ask for a decision** receipts — omitting `id` hides that control). Place short lists side by side inside a `columns` block.
  - **Tables**: `table` block with labelled `columns` (`align: "right"`, `sort: "text" | "number"`), `rows` with one cell per column, matching numeric `sort` keys (`null` for unsorted columns), row `id` anchors, and `filter: true` for longer tables.
  - **Trends and follow-ups**: `chart` (`bar`, `line`, `stacked`, `timeline`, `graph`) and `checklist`.
  - **Details and evidence**: `section` (required unique `id`, optional `collapsed: true`) containing tables or evidence blocks (`code` up to 400 lines, `diff`, `link`, `diagram`, `issues`).
  - **Links out**: `link` block (`label`, `url`, optional `note`) or `link: { url }` on stats, list lines, checklist items, table rows, or bar entries, timeline rows and graph nodes in charts. Every link sets either `to` (with optional `at`) or an `http`/`https` `url`, never both.
- Limits: at most 2 MB compact UTF-8 JSON, at most 200 items, `section`/`columns` nesting at most 4 deep, unique anchor IDs (`block.id`, `section.id`, list line `id`, table row `id`) within each report, and unique item/group IDs across the review.

## 3. Add the report to that Monday's bundle

Monday routines belong to one shared Monday bundle review (`reviewId: "monday-review-<YYYY-MM-DD>"`) with `bundle: { "title": "Monday review", "main": "<main-item-id>", "period": "<period>" }` (for example `main: "weekly-pulse"`, as in `products/diffpanel/examples/reports/monday-bundle.json`):

- Every other report item in the bundle sets `report.parent` to `bundle.main` (or another report item whose `parent` chain reaches `bundle.main` with no cycles) and is linked from `bundle.main` by a `{ "type": "report", "to": "<item-id>" }` card (and optionally a row in the main report's summary table). Use an unambiguous namespace separator for decision item IDs (for example `<routine-slug>:<local-id>`, such as `ci-health:retry-nightly`) and check every new item, group and anchor ID against the confirmed bundle request before publishing so routines never collide.
- Keep **one home** per routine and date so `publish_review` never hits `series_instance_conflict` or creates duplicate asks:
  - **Create revision 1**: designate one bundle publisher (for example the main Monday report routine) to create `monday-review-<YYYY-MM-DD>` at `revision: 1` when `get_decisions` returns `review_not_found` and no standalone review holds `(series.id, instanceDate)` yet.
  - **Update an existing open bundle**: check `get_decisions` for `monday-review-<YYYY-MM-DD>`, start from a confirmed copy whose `snapshot` matches `get_decisions` (per `diffpanel-review`), merge in your report item (with `series`, `instanceDate` and `report.parent`), its card/link in `bundle.main` and any decision items, and publish at `revision + 1`.
  - **Already published standalone**: if no bundle exists yet and you are not the bundle publisher (or no confirmed copy of an open Monday bundle is available) and no review holds `(series.id, instanceDate)` yet, publish the standalone review `<series-id>-<YYYY-MM-DD>` with `series` and `instanceDate`. Once published standalone, keep that review as the single home for the series date and any decision asks: do not drop `instanceDate` in a two-publish transfer (which risks losing the date if the bundle is submitted between publishes) and do not copy its decision items into the bundle (which would create a second live ask). Link to the standalone review's local URL from `bundle.main` (`link` block or table row `link: { url }`) instead.
  - **Submitted bundle**: if `monday-review-<YYYY-MM-DD>` is already `submitted`, check its confirmed request copy first. If it already holds `(series.id, instanceDate)`, do not publish a dated standalone review (it would fail with `series_instance_conflict`): reuse the submitted bundle's link and deliver any correction through the routine's existing channel until the owner reopens the bundle.

## 4. Decision asks and lifecycle (`diffpanel-review`)

Add decision items only when the report genuinely asks the owner for a decision; purely informational reports have none (`groups: []` or only the reports group).

- For each ask, add a decision item in a `decisions` group with `fromReport: "<report-item-id>"` and embed `{ "type": "decision", "item": "<decision-id>" }` inside the report (and in `bundle.main`'s decisions section when in a bundle).
- **Shared bundle ownership**: when several routines share a Monday bundle, designate one agent to run the bundle's decision loop, or scope each routine strictly to decision items whose `fromReport` matches its own report item ID so two routines never act on the same decision.
- **Attention-line decision asks (`decision_asked` / `decision_ask_withdrawn`)**:
  - **Assign a watcher**: a scheduled routine that publishes and exits will not see later asks. Whenever a report puts `id`s on `attention` lines — even when it starts with zero initial decision items — assign a watcher (a coordinator or session holding `wait_for_decisions`, or a scheduled poll of `get_decisions` `reports[].decisionAsked`) for that review or bundle. For a fire-and-forget report with no watcher, omit `id` on `attention` lines so the control is not shown.
  - **Keep the report item unchanged**: editing a report item resets its receipts (`readAt`, `acknowledgedAt` and every `decisionAsked` entry). Use `decision_asked` and `decision_ask_withdrawn` events to wake the watcher, then read fresh `get_decisions` (`reports[].decisionAsked`) and add decision items only for asks still present in those fresh receipts (and not already in the confirmed request copy). Answer all live asks for a report in one batched `revision + 1` publish from a confirmed copy: ensure `{ "id": "decisions", "title": "Needs your decision" }` exists in `groups` (a zero-decision report may have `groups: []`), add the decision item(s) to `items` (`group: "decisions"`, `fromReport: "<report-item-id>"`, deterministic line-derived ID such as `<routine-slug>:ask-<line-id>` so a resume skips already-answered lines), and leave the report item canonically unchanged so receipts carry over.
  - **Withdrawals, re-asks and submitted reviews**: check fresh `get_decisions` (`reports[].decisionAsked`) before acting on `decision_ask_withdrawn`. If the line is absent and you have not published a decision item for it yet, skip it. If the line is absent and you already published a decision item for it, do not automatically remove it in a new revision — the owner could decide it concurrently and `publish_review` would silently clear their choice; keep the item, optionally note the withdrawal with `reply` in its thread (owners cannot reply in item threads), and ask where the ask lives if you need owner confirmation to remove it (or let the owner clear or reject it in Diffpanel; when removing any item with owner confirmation, remove every `{ "type": "decision", "item": "<id>" }` block referencing it in the same revision). If the owner withdrew and asked again on the same line, fresh receipts show a live ask while `<routine-slug>:ask-<line-id>` already exists: do not post a withdrawn note; if the retained item still covers the new ask (including its comment), point the owner to it with `reply` or where the ask lives, and if the ask changed, confirm where the ask lives before editing the item so any recorded decision is preserved. If the review is already `submitted`, ask the owner to reopen it or answer where the ask lives.

Point to **`diffpanel-review`** (`products/diffpanel/skills/diffpanel-review/SKILL.md`) for everything else about decision asks and review recovery instead of repeating it here:

- shaping decision items (`actions`, `recommended`, `recommendationReason`, `comment.requiredFor`, `basis`);
- `revision_not_newer` reconciliation, `review_submitted`, and **Recover a lost publish response** after `daemon_unavailable`;
- waiting on decisions (`wait_for_decisions`, `get_decisions`, cursor handling), acting (`mark_working`, `mark_applied`, `reply`), resuming interrupted work, and posting the submitted summary.

## 5. Publish and share

1. Call `publish_review` with the request.
2. On `invalid_request`, fix every `{ path, rule }` in `issues` and publish again. On `series_instance_conflict`, note that `list_reviews` exposes only one series per review (the first dated report item by `item_id`), so it can hide a conflicting routine inside a multi-report Monday bundle: check the predictable candidate IDs (`<series-id>-<instanceDate>` and `monday-review-<instanceDate>`) with `get_decisions` and inspect their confirmed request copies, or query `/api/series/<seriesId>` when authorized to call the daemon HTTP API directly, and use `list_reviews` (with `includeArchived: true`) to spot other candidate or archived reviews. Never retry your standalone draft under the holding review's `reviewId`: to update an open holder, start from a confirmed copy of that holder's current request whose `snapshot` matches `get_decisions` (per `diffpanel-review`), merge only your intended edits while preserving every other routine's items and decisions, and publish at `revision + 1`. If no confirmed copy of the holder is available — or the holder is `submitted` — do not publish over it: reuse the holder's link if you have it and deliver any correction through the routine's existing channel until the owner reopens it. On `revision_not_newer`, `review_submitted` or `daemon_unavailable`, follow `diffpanel-review`.
3. Include the returned local `url` alongside the routine's existing delivery and note that the page opens on the owner's machine.
