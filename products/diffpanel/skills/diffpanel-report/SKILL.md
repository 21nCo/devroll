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
  - **Key numbers**: `stats` block (`label`, `value`, optional `delta` with `dir` and `good`, `note`, `tone`, `link`).
  - **Period changes and attention items**: `list` blocks with `style: "changes"` (`dir`, `good`) and `style: "attention"` (`tone` and a stable `id` on each line so the owner can ask for a decision from that line). Place short lists side by side inside a `columns` block.
  - **Tables**: `table` block with labelled `columns` (`align: "right"`, `sort: "text" | "number"`), `rows` with one cell per column, matching numeric `sort` keys (`null` for unsorted columns), row `id` anchors, and `filter: true` for longer tables.
  - **Trends and follow-ups**: `chart` (`bar`, `line`, `stacked`, `timeline`, `graph`) and `checklist`.
  - **Details and evidence**: `section` (required unique `id`, optional `collapsed: true`) containing tables or evidence blocks (`code` up to 400 lines, `diff`, `link`, `diagram`, `issues`).
  - **Links out**: `link` block (`label`, `url`, optional `note`) or `link: { url }` on stats, list lines, checklist items, table rows or chart points. Every link sets either `to` (with optional `at`) or an `http`/`https` `url`, never both.
- Limits: at most 2 MB compact UTF-8 JSON, at most 200 items, `section`/`columns` nesting at most 4 deep, unique anchor IDs (`block.id`, `section.id`, list line `id`, table row `id`) within each report, and unique item/group IDs across the review.

## 3. Add the report to that Monday's bundle

Monday routines belong to one shared Monday bundle review (`reviewId: "monday-review-<YYYY-MM-DD>"`) with `bundle: { "title": "Monday review", "main": "<main-item-id>", "period": "<period>" }` (for example `main: "weekly-pulse"`, as in `products/diffpanel/examples/reports/monday-bundle.json`):

- Every other report item in the bundle sets `report.parent` to `bundle.main` (or another report item whose `parent` chain reaches `bundle.main` with no cycles) and is linked from `bundle.main` by a `{ "type": "report", "to": "<item-id>" }` card (and optionally a row in the main report's summary table). Prefix decision item IDs with the routine slug (for example `ci-health-retry-nightly`) so routines in the same bundle never collide on `items[].id`.
- Give `(series, instanceDate)` to only **one** review for that routine and date so `publish_review` does not fail with `series_instance_conflict`:
  - When publishing directly into the Monday bundle, put `series` and `instanceDate` on the routine's report item inside the bundle (do not also publish a separate dated standalone review for that same date).
  - When adding to an existing Monday bundle review, check `list_reviews` and `get_decisions` for `monday-review-<YYYY-MM-DD>`, start from a confirmed copy of the current bundle request whose `snapshot` matches `get_decisions` (per `diffpanel-review`), add or update your report item, its card/link in `bundle.main` and any decision items, and publish at `revision + 1`.
  - If no confirmed copy of the Monday bundle is available yet, or the bundle is already `submitted`, publish the standalone review `<series-id>-<YYYY-MM-DD>` with `series` and `instanceDate` so the report is not delayed. If an open Monday bundle later adopts that report as the dated instance for that date, first publish a new revision of the standalone review without `instanceDate` to free `(series.id, instanceDate)`; otherwise omit `instanceDate` on the duplicate bundle copy (noting that only the dated instance shows earlier weeks).

## 4. Decision asks and lifecycle (`diffpanel-review`)

Add decision items only when the report genuinely asks the owner for a decision; purely informational reports have none (`groups: []` or only the reports group).

For each ask:

- Add a decision item in a `decisions` group with `fromReport: "<report-item-id>"`.
- Embed `{ "type": "decision", "item": "<decision-id>" }` inside the report (and in `bundle.main`'s decisions section when in a bundle).

Point to **`diffpanel-review`** (`products/diffpanel/skills/diffpanel-review/SKILL.md`) for everything about decision asks and review recovery instead of repeating it here:

- shaping decision items (`actions`, `recommended`, `recommendationReason`, `comment.requiredFor`, `basis`);
- `revision_not_newer` reconciliation, `review_submitted`, and **Recover a lost publish response** after `daemon_unavailable`;
- waiting on decisions (`wait_for_decisions`, `get_decisions`, cursor handling and `decision_asked` events from report attention lines), acting (`mark_working`, `mark_applied`, `reply`), resuming interrupted work, and posting the submitted summary.

## 5. Publish and share

1. Call `publish_review` with the request.
2. On `invalid_request`, fix every `{ path, rule }` in `issues` and publish again. On `series_instance_conflict`, call `list_reviews` (with `includeArchived: true` if needed) to find which review already holds `(series.id, instanceDate)` and either publish a higher `revision` of that review or resolve the duplicate date as in step 3. On `revision_not_newer`, `review_submitted` or `daemon_unavailable`, follow `diffpanel-review`.
3. Include the returned local `url` alongside the routine's existing delivery and note that the page opens on the owner's machine.
