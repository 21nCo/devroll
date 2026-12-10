# Diffpanel decision reviews: design mockup

A local Iterbar mockup of Diffpanel's planned web surface used as a review tool for complex decisions (Dx item 725).
An agent sends a review; the owner decides item by item, or accepts the rest as recommended; the decisions go back
to the agent as structured data over MCP. It is a design artifact, not product code, and not a workspace package.

```bash
npm install
npx vite --host 127.0.0.1 --port 5185
```

Open `http://127.0.0.1:5185/#/audit`. Routes: `#/audit`, `#/roadmap`, `#/contract`; add `?state=undecided|partial|stale|submitted`.
The dashed "Mockup state" control in the top bar jumps between those states, and its "Host" half switches what
Diffpanel's host reports: `CLI` (the `diffpanel` CLI found VS Code, Cursor and Zed), `Extension` (the page runs inside the
VS Code extension) or `None found`. The URL form is `&host=extension|none`. The control is not part of the design.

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
- Stale state: replays real history. Draft 14's v5 copy was written against skillplane `fc4ccdd9`; #93 then added a
  migration test in its evidence area (`f74bfa2d`). No roadmap issue changed after the third version was written.
- The partly decided and submitted states preset a few owner decisions; everything else is what you click.

## Design choices (picked Dec 9)

The owner picked a winner for each Iterbar slot, and the mockup now renders only the picks:

- Layout: the item list with a side detail, on both review screens.
- Roadmap visuals: the dependency graph and timeline in a collapsible band above the list.
- Graph style: release swimlanes.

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
