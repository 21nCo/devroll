# Diffpanel decision reviews: design mockup

A local Iterbar mockup of Diffpanel's planned web surface used as a review tool for complex decisions (Dx item 725).
An agent sends a review; the owner decides item by item, or accepts the rest as recommended; the decisions go back
to the agent as structured data over MCP. It is a design artifact, not product code, and not a workspace package.

```bash
npm install
npx vite --host 127.0.0.1 --port 5185
```

Or run it under [DevFn](https://www.npmjs.com/package/@devfn/cli), which leases the port and publishes an `https`
`.localhost` route through its shared Caddy (internal TLS; no DNS or hosts changes):

```bash
npx @devfn/cli doctor --trust            # first run only: trust this manifest
npx @devfn/cli up --profile review --json
```

Open `urls.web` from the `up --json` receipt: `https://diffpanel-review-mockup-o-<owner>.localhost`, with `:8443` on
macOS unless port 443 is forwarded to DevFn's Caddy (the receipt keeps showing `:8443`; the same host without a port
also works then). DevFn does not install Caddy's local CA into any trust store, so the browser warns about the
certificate until you trust that CA or accept the warning for this host. `vite.config.ts` derives the route host from
`DEVFN_INSTANCE_ID` so Iterbar's daemon accepts both origins. Stop it with:

```bash
npx @devfn/cli down
```

Without DevFn the fixed :5185 start above works as before.

Open `http://127.0.0.1:5185/#/monday`. Routes: `#/monday`, `#/vite`, `#/audit`, `#/roadmap`, `#/contract`, `#/schema`;
deep links `#/<review>/r/<item>/a/<anchor>`; add `?state=undecided|partial|stale|submitted`.
In `vite dev`, Iterbar's Dev sheet has a "Mockup" group with two selects (`src/lib/dev-controls.ts`): "Review state"
jumps between those states, and "Host" switches what Diffpanel's host reports: `CLI` (the `diffpanel` CLI found VS Code,
Cursor and Zed), `Extension` (the page runs inside the VS Code extension) or `None found`. The URL form is
`&host=extension|none`. Both follow the URL, so a deep link sets them, and a choice in the sheet updates the URL. They are
not part of the design, and a production build leaves them out (`npx iterbar check` fails if any reach it).

## Content

All items are real; `src/fixtures/*.json` is shaped like the proposed request schema.

- `audit-review.json`: the 15 audit fixes from Orca item 377 (audit-review-v6, Dec 8): titles, summaries, fixes,
  Linear notes and evidence links as written, plus the code at each evidence location at the audited commit, the real
  diff of skillplane #93 (the change behind draft 14's updated evidence), and two sequence diagrams the agent wrote
  from drafts 2 and 8.
- `roadmap-review.json`: Orca 0's third roadmap version (Orca item 610, Dec 9): homes for the 81 leftover issues as
  30 decisions (5 new projects, 8 moves, 13 team-queue groups, 1 closure, 2 rules), with issue titles, states and
  "blocks" links read from Linear on Dec 9. The release lanes are a draft from the owner's Dec 9 release answers;
  Orca 0's fourth version replaces them. Forecasts are the Dec 7 roadmap's.
- `monday-review.json`: a bundle of six linked reports for 7 to 14 Dec built from that morning's real routine runs
  (pulse weekly is the main report; weekly loop review, worker review, CI health, Cx review and Orca routine drift
  sit under it), plus the four decisions those reports raised. Numbers are as the reports wrote them. Bots are named
  Orca and Orca 0.
- `vite-week.json`: a standalone, non-21n report: vitejs/vite activity for 7 to 13 Dec, read from GitHub's public API
  on 15 Dec (merged PRs, issues opened and closed per day, releases).
- Stale state: replays real history. Draft 14's v5 copy was written against skillplane `fc4ccdd9`; #93 then added a
  migration test in its evidence area (`f74bfa2d`). No roadmap issue changed after the third version was written.
- The partly decided and submitted states preset a few owner decisions; everything else is what you click.

## Design choices (picked Dec 9)

The owner picked a winner for each Iterbar slot, and the mockup now renders only the picks:

- Layout: the item list with a side detail, on both review screens.
- Roadmap visuals: the dependency graph and timeline in a collapsible band above the list.
- Graph style: release swimlanes.

## Report items (Dec 15)

Reports are generic: any agent or tool builds one from the blocks documented on the Report schema page (`#/schema`,
types in `src/lib/schema.ts`): text with inline links, stat tiles, lists (changes, attention), charts (bar, line,
stacked, timeline, graph), sortable and filterable tables, checklists, collapsible sections, columns, report cards,
inline decisions, and every evidence block. A report item has no actions, never counts as open and is skipped by Accept
the rest; opening it marks it read. Decision items work inside a report (a `decision` block) and in the list.

- Linking: links (`{to, at?, url?}`) sit on stat tiles, list lines, bars, table rows, timeline rows, graph nodes,
  checklist items and inline text (`[label](r:loop-review#accounts)`). A link opens the target in place with a
  breadcrumb (bundle › parent › report) and a Back chip, and is a deep link to a section, row or line.
- Bundle or standalone: `bundle {title, main, period}` makes the reports one set (the Monday review); a review with one
  report and no bundle is a standalone report (the Vite digest), rendered full width with nothing to submit.
- Export and backup: Export in the header (or Export this report in a report's footer) opens the sheet: scope (bundle
  or this report), the two files, and the backup steps to the tron Artifacts row with the page summary. The agent does
  the upload over MCP (`export_ready`, then `backup_status`); Diffpanel never writes to Notion. The mockup simulates
  the backup and uploads nothing.
- Real exports: `scripts/export-report.mjs <fixture> <out-dir> [scenario]` renders a review with the same Svelte
  blocks through Vite's SSR loader into one self-contained HTML file (styles, two font weights and a small script for
  sorting, filtering and anchor targets inlined) plus its source JSON. `public/exports/` holds the Monday bundle
  (partly decided state) and the Vite report; their links between reports are in-page anchors and work offline.

Picked Dec 16 (Iterbar slots collapsed): report cards in a strip above the list (`report-glance: cards`), reports listed
before decisions (`report-order: reports-first`), and the optional light actions on reports (`report-actions: light`:
Acknowledge, and Ask for a decision on an attention line, both sent back as `reports[]` receipts).

Mobbin references for report items: GitHub Insights Pulse, Plausible, Tines Monitoring, Asana portfolio Progress,
Superhuman Mail's Latest updates column. For linking and export: Wise Statements and reports (a report index whose
rows open each report), Render blueprint syncs (breadcrumb back to the parent, sync steps with status), Gamma's export
panel (a static copy, with in-progress status) and Causal's export dialog (scope, target, output).

## Mobbin references

- Item list with per-item actions: Plane Intake (list, detail, Accept/Decline), Reddit mod Queue (queue, detail,
  comment, approve/remove), Graphite Inbox (sections with counts), Plain Tasks (list with a properties panel).
- Dependency graph and timeline: Jira Plans Dependencies (cards joined by "blocks" edges), Linear project timeline
  (blocking dependency on hover), Plane work-item timeline (dependency arrow), Jira Plans Timeline (rows grouped by
  team), Productboard initiatives (lanes by status, "colour by").
- Batch approval: Deel Action required ("Approve all your pending (71)"), incident.io bulk action bar and confirm
  dialog, Airwallex spend requests ("Pending your approval" summary).

## Proposed contract

See `src/lib/schema.ts` and the Agent contract page. In brief:

- Request `diffpanel.review/1`: `reviewId`, `revision`, `title`, `ask`, `requestedBy` (agent name), `origin` (where the ask lives: an Orca item, Linear issue, PR or URL), `context`,
  `items[]` (summary, proposal, badges, evidence: code at a commit, diff, link, sequence diagram, Linear issues),
  `actions[]` per item (2-5 of `{id, kind: accept|reject|later|custom, label, outcome}`), `recommended`,
  `comment.requiredFor`, `basis[]` (git ref and commit, or Linear issue and `updatedAt`), `visuals[]`, `releases[]`.
- Decisions `diffpanel.decisions/1`: `reviewId`, `revision`, `snapshot` (sha256 of the request), `state`,
  `decisions[]` (`itemId`, `actionId`, `kind`, `label`, `outcome`, `comment`, `decidedAt`, `via`, `basis`), `open[]`,
  `stale[]`, `summary` (the line the agent posts where the ask lives).
- Host `diffpanel.host/1` (from the CLI or the extension, never sent to the agent): `kind` (cli or extension),
  `currentEditor` in the extension, `scannedAt`, `editors[]` (`id`, `name`, `found`: a command on PATH or an app bundle).
  The Open in menu and Settings list only these editors.
- MCP: `publish_review`, `wait_for_decisions` (cursor-based, like Iterbar's `wait_for_feedback`), `get_decisions`,
  `mark_working` / `mark_applied`, `reply`, `list_reviews`.
