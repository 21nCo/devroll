---
name: iterbar
description: Iterate on a web UI with the user through Iterbar, a dev bar that collects comments on page elements and choices between variants. Use when a user asks for several variants of a component or section to compare, to work through or wait for Iterbar feedback, to answer comments left in the dev bar, or to keep a chosen variant and remove the others.
---

# Iterbar

Iterbar lets the user look at a running dev page, switch between variants of a section, point at an element and leave
a comment, or pick a winning variant. You read that feedback, change the code, and answer in the same thread; the
user sees your replies and statuses live in the bar.

Iterbar shows seen and working automatically. Reads such as `get_feedback`, `get_batch`, unfiltered `list_feedback`
and `wait_for_feedback` record delivery. Filtered `list_feedback` and `list_unacknowledged_feedback` leave delivery
unchanged. Set the status to `working` when work begins. Use replies for substantive updates, such as what changed or a
specific question the user can answer.

You reach Iterbar only through the `iterbar` MCP server's tools. Never read or write `.iterbar/` yourself, except to
open an attachment file whose `path` a tool gave you.

## Prerequisites

1. The `iterbar` MCP tools are available (`list_feedback`, `get_feedback`, `get_batch`, `reply`, `set_status`,
   `get_slot_picks`, `list_slots`, `wait_for_feedback`). If they are not, stop and ask the user to add the server; see
   [references/setup.md](references/setup.md). If only `announce_update` is missing, the project's Iterbar MCP server is
   older than this skill: work through feedback as usual, without announcing (see
   [Announce a preview update](#announce-a-preview-update)).
   If `list_unacknowledged_feedback` or `acknowledge_feedback` is missing, ask the user to update Iterbar and restart
   the MCP server before relying on the acknowledgement tools.
2. The daemon runs. Call `list_feedback`. If it fails with error code `daemon_unavailable`, ask the user to run
   `iterbar dev` in the project root (or the app's dev server, when its Iterbar plugin starts the daemon), then
   retry. Do not try to start long-running processes yourself unless the user asks you to.

Read [references/tools.md](references/tools.md) for every tool's inputs, results and errors.

## Create N variants in a slot

A slot is one place in the UI that renders one of several named variants. Only the active variant renders; the bar
switches between them in place, and the `iterbar` URL parameter (`?iterbar=pricing:v2`) selects one for a link.

1. Pick a slot name for the section (for example `pricing` or `hero`). Slot and variant names are 1 to 64 letters,
   digits, `_`, `.` or `-`, starting with a letter or digit; they must not contain `:` or `,`.
2. Keep the current implementation as the first variant, unchanged, so the user can compare against it. Write each
   new variant as its own component next to it, named after the variant (`PricingV2`, `PricingCompact`).
3. Render them through the framework's Variants component, with the current variant as the default. The snippet is
   illustrative: the framework packages are not published yet, so the project's Iterbar setup decides the exact import
   and props; follow what the project already uses.

   ```tsx
   import { Variants } from "@iterbar/react";

   <Variants
     slot="pricing"
     variants={{ v1: Pricing, v2: PricingV2, v3: PricingCompact }}
     default="v1"
     descriptions={{ v1: "Current table", v2: "Cards with the plan names first", v3: "One dense row per plan" }}
   />
   ```

   Use the Svelte component in a Svelte app. In production builds `Variants` renders only the default.
   Give every variant a `descriptions` entry: a short phrase (at most 160 characters) saying what it tries. The bar
   shows it under the variant's name, so the user can choose without switching to each one.
4. Make the variants genuinely different in the dimension the user asked about (layout, density, copy, emphasis),
   and keep everything else equal so the comparison is fair. Each variant must work on its own: same props, same
   data, no shared state that only one of them sets.
5. Ask the user to open the page. Once it has loaded, `list_slots` shows the slot with its variants; if the slot is
   missing, the page has not rendered it yet or the bar is not on the page.
6. Tell the user which variants exist and what differs between them, then wait for feedback (below).

## Iterate on comments

Work in a loop, one feedback item at a time, oldest first. An item that chooses a winner (a `choose_variant` item, or
a comment that chooses a winner for a slot) is a pick: handle it only under "Collapse to a chosen variant" below,
replies in its thread included. The steps here and under Batches never claim a pick, change code for it, set its
status, or reopen it on a reply.

Every status you set after reading an item passes `expectedStatus`: the status you last read for it. The change is
then made only while the item still has that status. A last read that shows the item archived, resolved or done sets
no status and changes no code from the step you were on (`done` or `needs-info` over an archive would undo the user's
choice): only an unanswered user reply in it reopens it, as step 1 says. If the `set_status` tool you have lists no `expectedStatus`
input, the project's Iterbar MCP server is older than this skill and would drop it: set no status, change no code, and ask
the user to update Iterbar in the project and restart the MCP server. If `set_status` fails with `daemon_outdated`, the running
daemon is the older one: set no status, change no code, and ask the user to update Iterbar and restart the dev server (`iterbar dev`).
If `set_status` fails with `status_changed`, the user or another agent changed the item since you read it (archived
it, say): read it again with `get_feedback`, change no code for it, and handle it from what it says now. If it is now
archived, resolved, done or deleted, drop the change that failed; an unanswered user reply in it is still handled as
step 1 and step 7 say.

1. At the start of a session, before you have a cursor, call `list_feedback` without filters and keep its `cursor`.
   A listing without a cursor counts everything sent before it as seen, so at the start of a session check every item
   it returns, whatever its status, resolved and done ones included, using the replies each item carries.
   Call `list_unacknowledged_feedback` and use its `pendingKeys` to decide what still needs handling. Except on a
   winner pick, an acknowledged event needs no more work, including when it comes back in a poll or its thread is still open. Use `list_feedback`
   to resume unfinished `working` items left by an interrupted session once you know no agent is still working on them.
   Claiming acknowledges the original feedback, so these items may be absent from the pending list. A pending original
   comment on a thread marked archived, done or resolved needs no code or status change. Clear its key with
   `acknowledge_feedback` after handling any pending user replies you read. Handle other pending new feedback.
   An open thread whose original-feedback key is pending again was reopened by the user and needs handling, also when
   you handled that event before.
   An acknowledgement never settles a winner pick: `get_slot_picks` decides what the pick still needs, also when the
   pending list omits it.
   Among pending replies, answer any user reply that no later agent reply answers, judged by what the replies say,
   not by who wrote last. A user may have replied after an
   earlier session read the thread and before it replied; that reply comes before the agent's, yet nobody has
   answered it. A user can also reply on a thread after it was resolved, and the reply leaves its status unchanged.
   Such a reply on a resolved or done thread reopens it: `set_status` `working` and handle it like new feedback. A
   thread whose user replies are all answered needs no further reply. When all the pending events you read on a
   thread have been handled, use `acknowledge_feedback` if you have no reply or status change to make. For that
   check, call `get_feedback` only when you need an
   item's detail, with `includeAttachments: false` unless you need its screenshot or evidence.
   To pick up what arrived while you worked, call `list_feedback` again without filters and with your latest
   `cursor`: its `events` say what arrived since that cursor (`created` items and `user_reply` answers), and the
   cursor it returns moves past them. Check `list_unacknowledged_feedback` for pending work when that poll reports a
   positive or unknown count. Never take work from a filtered listing: it hands your cursor back unchanged,
   so the next wait returns its items again even after you have handled them.
2. For each item, `get_feedback`. Use `target.sourceLocation` (project-relative `path:line:column`), the selector,
   the text excerpt, the screenshot and `activeVariants` to find exactly what the user meant. A comment applies to
   the variant that was active when it was sent (`activeVariants`); change that variant, not the others, unless the
   user asks otherwise. The evidence attachment holds network, WebSocket, and masked console and error events from around that moment;
   read it when the comment is about broken behavior.
   A comment made on a page with dev controls carries `devState`: each control's `state`, the latest runs in `actions`
   (successful runs and time runs, in the order they started, each with its `input`, when it ran and whether the user or
   an agent ran it) and the dev `clock`. To see what the user saw, replay it on a freshly loaded dev page, never on the
   page the user is working in: actions are not undone, so replaying them where they already ran applies them twice.
   Open the page yourself at a URL the user's tab does not have (the same page with an extra unused query parameter,
   say) and pass that `pageUrl` on every `run_control` and `get_control_state`, so no call reaches the user's tab even
   if it reloads; use a
   fresh page for each comment you replay. Then read its states with `get_control_state`: first `run_control` each
   select, toggle, number, date or time control that has no run in `actions` and whose state differs from the
   snapshot, with the snapshot's state (`{ time, frozen }` for a time control); then
   `run_control` each action in order with its `input` (a time run whose handler failed may fail again: the clock still
   moves, so go on); then `run_control` any of those controls whose state still differs. Skip value controls, which are
   read-only, and any value shown as `{ "iterbar.truncated": true }`. Older comments can hold a time input as a time of
   day (`"17:00"`): it is read on the dev clock's date at replay, so the date can differ from the user's.
3. `set_status` to `working`, with `expectedStatus` the status you last read, before you change code.
4. Make the change. Keep it scoped to what the comment asks.
5. Right before you reply and set a thread done or needs-info, read it again with `get_feedback` so your reply
   covers every user reply in it. Then `reply` with what you changed in a sentence or two (file and variant), and
   `set_status` to `done`.
6. When the comment is ambiguous, `reply` with one specific question and `set_status` to `needs-info` instead of
   guessing (read the thread again first, as above). Their answer arrives as a user reply in the same thread.
7. When the user says a thread is finished, or you have answered a question that needs no change, `set_status` to
   `done` too. (`resolved` is an older name for `done`; the bar shows both as Done.) Threads the user archived in the
   bar (`archived`) need nothing from you unless a user reply in them is unanswered.

### Threads the bar's own agent answers

The user can also hand a thread to an agent that runs inside the bar, with "Ask agent". Such an item carries
`barAgent` (with the time it was handed over), and that agent's replies have an author name that ends in "in the bar"
(for example "Claude Code in the bar"). While an item is handed over, `wait_for_feedback` and `list_feedback` give you
no events for it, and `set_status` `working` on it fails with `status_changed`. Leave it alone: change no code for it,
set no status and add no reply. It is `working` while that agent runs and `needs-info` with its answer once it stops.
What the user types to that agent is not a reply in the thread. Take the thread up again only when a new user reply in
it arrives as an event, which happens once the user has turned "Ask agent" off, and then read the whole thread first:
the code may already have changed.

It works the other way too: while an item you set `working` is yours, the bar tells the user that an agent is already
working on it and does not start its own agent on it until you set another status.

### Page reloads

Do not warn the user before an edit that makes the dev page reload, and do not wait for them to finish commenting. With
the Vite plugin, the bar holds a full reload while a comment is open, waiting in the draft tray or being sent, and
shows an "Update ready, reload" chip the user clicks when ready. Until then their page can still show the code from
before your change.

### Batches

The user can collect several comments in the bar's draft tray and send them together. Every item of such a batch has
the same `batchId` (items sent on their own have none). When actionable original feedback is pending on a batch item,
or you are resuming an interrupted batch, work through the batch as one change. A later user reply on one item of a
batch is about that thread only: handle it like any reply, without reopening the rest of the batch.

1. `get_batch` with that `batchId`, keeping `includeAttachments` at its default (`true`): look at the screenshots,
   since they show what the user saw. It returns every item of the batch in the order the user put them in the tray,
   each with its target, `sourceLocation`, selector, text excerpt and `activeVariants`, and every screenshot (each
   labelled with its item's id). Past 24 MiB in one call a screenshot is not inlined (`inlined: false`); open its
   `path` when you need it. If `complete` is `false` and `lastArrivedAt` is under a minute ago, the rest is still
   being sent: `wait_for_feedback` with your cursor and a `timeoutSeconds` no longer than what is left of that minute,
   then call `get_batch` again. Keep any events that wait returns for other threads and handle them after the batch,
   as you would any wait result; continue with the cursor it returned. If `lastArrivedAt` is older than a minute, the
   rest will not come; work on what is there. Read all of them before you change anything: comments in a batch often relate (the same component, a
   consistent style), and one edit may answer several.
2. First set aside every pick in the batch (see "Collapse to a chosen variant"), before any `set_status`: the steps
   below never claim a pick, change code for it, reply on it or set its status, and you handle each one under that
   section after the batch. This holds over `get_batch`'s general description, and for `supersededBy` links too,
   which mean the user sent a comment again (perhaps edited): when the entry with the link is itself a pick, leave it
   to that section. `get_slot_picks` counts a pick sent again in the same batch place as replaced by
   the newer copy, pick or not, and lists a replaced pick that is still open to be closed.

   Choose the unfinished items: from `list_unacknowledged_feedback`, the batch's actionable comments with a pending
   original `feedback:<id>` key; from the `get_batch` result, the `working` items you are resuming. Claiming
   acknowledged those, so the unacknowledged list may omit them. Leave acknowledged `open` items alone.
   In the rest of this step, unfinished items are the items you selected here.
   Then `set_status` `working` on every other unfinished item of the batch (leave items already done alone), each with
   `expectedStatus` the status `get_batch` gave it; one that fails with `status_changed` is read again first. An entry
   that is not a pick and has such a link is an earlier copy, even when the copy it names is a pick: act on the copy
   it names if it also needs action (under that section, for a pick), and on this one reply that it was sent again and set it `resolved`. Judge the newest copy against the code as it is now:
   if the code already does what it asks (an earlier copy you finished may have done it), reply that it is done and
   set it `done`; otherwise make the change.
3. Make the changes.
4. For each item you worked on: read it again with `get_feedback` (`includeAttachments: false`), `reply` with what you changed for
   that comment, and `set_status` `done`, or ask and set `needs-info` for that item alone.
5. The batch's items also arrive as separate `created` events; once you have handled the batch, treat those events as
   handled.

When nothing new is left, call `wait_for_feedback` with the latest `cursor` (from the unfiltered `list_feedback`
or the previous wait). It returns when a user sends new feedback or replies in a thread:

- `outcome: "feedback"`: `events` says whether an item is new (`created`) or has a new user reply (`user_reply` with
  its `replyId`). Use the pending keys to decide which events to handle. Continue with the returned `cursor`.
- `outcome: "timeout"`: nothing arrived. Wait again with the returned `cursor`, or stop.

Before you stop, call `list_feedback` without filters and with your latest cursor once more to see if a user replied
after your last read. Before you stop, `list_unacknowledged_feedback`
must return an empty `items` list. Check it when an unfiltered listing or a wait reports a positive
`unacknowledged` count, or `null` because it could not read the count. The count is of event keys across all
threads, including on timeout. Read and handle the
pending events it lists, even if your cursor is past them. If you have handled a thread and it needs no reply or
status change, use `acknowledge_feedback` with its `feedbackId`. It acknowledges the original feedback and the user
replies this connection already showed you. If it fails with `status_changed`, the original feedback stays pending
because the thread's status is no longer the one you saw: read it again and handle it from what it says now. Repeat the check, then tell the user you are stopping.

If either tool fails with `daemon_outdated`, ask the user to update Iterbar in the project and restart the dev
server. A missing tool or a failed check cannot confirm the backlog is clear.

Always pass the most recent cursor, to `list_feedback` as well as to `wait_for_feedback`, so nothing sent while you
were working is missed. Never start over without one once you have it. A filtered `list_feedback` is only for
looking something up. Your own replies and status changes never end a wait. The default timeout is 300 seconds and
the maximum 1,800; if your client gives up on long tool calls, use a shorter `timeoutSeconds` and wait again.

Events are delivered at least once: after a very large burst, or when a wait's timeout cuts its cursor upkeep short,
an event you already got can come back, from either tool. A `created` event is identified by its `feedbackId` and a
`user_reply` event by its `replyId`: remember the ones you have handled (a user reply you read and answered counts)
and skip an event you already handled or that the stored backlog shows is acknowledged. The exception is a thread the
user reopened: an open thread whose original-feedback key is pending again needs handling, also when you handled its
`created` event before. Look for pending events,
including a user reply that arrived while you were working, even when your own reply now comes after it: read the
thread with `get_feedback` and handle it. The same
check covers an item you acted on after a filtered lookup showed it.

If any tool fails with `daemon_unavailable` during the loop, the user stopped the dev server or daemon. Tell them to
run `iterbar dev` again; keep your cursor, and continue with it once it is back. A failed wait may carry a newer
`cursor` next to its error; use that one when it does.

## Announce a preview update

Before a change that interrupts the running preview (switching branches, installing dependencies, restarting the dev
server, a migration, a large edit), call `announce_update` with a short `note` and, when you can estimate it,
`etaSeconds`. Every connected bar shows "Update coming:" and your note until you clear it, it expires or the page loads
again. The user may not be looking at the page, so do not count on the user having seen one.

- Announce instead of replying: never post a `reply` in a feedback thread only to say that the preview is about to
  change. A reply says what you did or asks a question.
- Once the preview is ready again, call `announce_update` with `clear: true`. If the update takes longer than you said,
  announce again: a new announcement replaces the current one. If another agent's announcement has replaced yours, the
  clear leaves it in place and returns it; that agent clears it.
- An announcement is not feedback: it creates no thread, changes no status and never ends a `wait_for_feedback`. Keep
  setting statuses and replying on the items you work on as above.
- If it fails with `daemon_outdated`, nothing was announced. Go on with the change without announcing it, do not reply
  in a thread instead, and ask the user to update Iterbar and restart the dev server when it suits them.
- If you have no `announce_update` tool while the other Iterbar tools are there, do the same, but ask the user to update
  Iterbar in the project and restart the MCP server. Adding the server again does not help.

## Collapse to a chosen variant

The user picks a winner with a `choose_variant` feedback item (`choice: { slot, variant }`, with an optional note in
`text`), which the bar's "Choose … as the winner" button under a slot's variants sends, or says so in a comment. Every
pick for a slot belongs to one ordered history, which `get_slot_picks` reads: apply picks only through it, one slot at
a time. A later pick (a correction, or a pick of the variant already shown) is the next event in that history; an
archive withdraws the pick it is on and leaves the others in order.

Your replies on a pick record what you did, by their first line, which names the pick's variant and slot; start no
other reply on a pick with one of these:

- ``Rendering variant `<variant>` of slot `<slot>`.`` right before you change the slot's render for it, with a second
  line `Before:` naming what the slot rendered (its `Variants` element, or a variant directly), then the file and line
  of the code you are about to replace and that code exactly as it is, in a fenced block, so it can be put back as it
  was;
- ``Applied variant `<variant>` of slot `<slot>`.`` once it is recorded `done`;
- ``Not applying variant `<variant>` of slot `<slot>`.`` when you close it without applying it (declined, decided by a
  later pick, or a replaced copy);
- ``Asking about variant `<variant>` of slot `<slot>`.`` when you set it `needs-info` with a question;
- ``Put back the render before variant `<variant>` of slot `<slot>`.`` when you put back the render you changed for it;
- `Clean up the other variants?` when you ask the user whether to delete the discarded variants' code, naming it;
- `Cleaned up.` after deleting that code, once the user said yes.

For a comment that a later user reply made a pick, the lines above that name a variant and slot end `` from reply `<replyId>`.`` (that reply's id)
instead of `.`, so the pick keeps its place in the history in a later session.

Every reply that answers a user reply on a pick also has the line ``Read up to reply `<replyId>`.``, naming the newest
user reply you read in that thread. `get_slot_picks` counts a user reply as unread, and sends the pick to `review`,
until such a line names it or a later reply; who wrote last does not count. So never add that line for a reply you
have not read, and leave it out of replies that answer no user reply. A comment pick that has none of these lines yet
gets one before you set it `resolved` or `needs-info`, so a stop never leaves it without its slot and variant: `reply`
with the line you are about to record, without the `Read up to reply` line, then set the status, then answer with that
line. Claiming it `working` needs no line first: an open or working comment is listed in `unread` until you name it.

A pick counts as applied only once your `Applied` line follows its `done` with no unread user reply before it: a pick
the user marks Done in the bar without one is closed, not applied, and archiving an applied pick only puts it away.
When a session starts, run step 3 for every slot with a pick whose newest such line is `Rendering` or `Applied`,
whatever its status, so an interrupted edit or clean-up is finished. `needs-info` means waiting for the user; `open` or
`working`, eligible. An acknowledgement neither decides a pick nor counts as reading a reply: a pick ends when it is
applied, declined or closed.

A slot is the `Variants` element that renders on the item's `pageUrl` under the name `choice.slot`; slot names are
unique only within a page. Pass `get_slot_picks` the item's `pageUrl`, and also any other URL that you find renders
the same `Variants` element (a query string the app ignores, for example).

1. Find the picks. A `choose_variant` item is a pick. A comment is a pick only when its own text and element name
   exactly one slot and one variant without doubt: pass it to `get_slot_picks` in `commentPicks`, with that variant,
   every time you call it for that slot. Pass every other comment on the slot's pages that you have read in
   `readComments`; those are handled as the sections above say. For a comment that chooses a winner but is not a
   clear pick, change no code: read it again with `get_feedback` and, only if it is still `open` or `working`,
   `set_status` `needs-info`, then `reply` asking which slot and variant the user means. When a later user reply in
   it names one slot and variant without doubt, it is a comment pick from then on: pass that reply's id as its
   `replyId`.
2. If more than one `Variants` element named `choice.slot` can render under the item's `pageUrl` (`pageUrl` has no
   fragment, so different hash routes or views count), change no code: `set_status` `needs-info` on the pick, then
   `reply` with the `Asking about` line, naming where each one renders.
3. Call `get_slot_picks`. First put back each render edit it lists in `unrecorded`, newest first, unless that pick is
   `next` and the action is `apply` or `read`. For one that is `done` or `resolved` (a session stopped before its
   `Applied` line, the user marked it Done meanwhile, or a user reply arrived before its `Applied` line), first
   `set_status` `needs-info` with `expectedStatus` the status you read: it then waits in front of the older picks, so
   none of them is applied or cleaned up until the user answers. Then read its thread. If the slot still renders its
   variant exactly as your edit left it, put back the code its `Rendering` reply quotes, at the place it names (the
   other variants' code is all still there, since nothing is cleaned up before a pick is applied). If that place still
   holds the quoted code exactly (the session stopped before the edit), there is nothing to put back. Either way,
   `reply` with the `Put back` line, asking whether they still want the variant when the pick is `needs-info`. If that
   place holds neither, someone changed it since: change nothing, `reply` naming the change and asking the user how to
   go on, and set it `needs-info` first unless it is `archived`. Leave a render your replies do not explain as it is,
   such as an earlier collapse or an edit the user made. Then close every pick listed in `superseded`: read it again with
   `get_feedback` and, only if it is still `open`, `working` or `needs-info`, `set_status` `resolved` with
   `expectedStatus` the status you read, then `reply` with the `Not applying` line that a later pick for this slot
   decided it (or that it was sent again, for a replaced copy). Then follow the `action`:
   - `read`: read each `unread` comment with `get_feedback`, and add it to `commentPicks` or `readComments` as step 1
     says (a user reply in a comment you read before can make it a pick, with that reply as its `replyId`). A comment
     a reply made a pick while it was `done` or `resolved` is a new pick: `set_status` `working` on it, with
     `expectedStatus` the status you read. Answer the user reply in a comment you add
     to `readComments` as the sections above say; one you add to `commentPicks` is answered under `review`.
   - `none` or `close`: once the superseded picks are closed, go on with the clean-up as step 4 says while `cleanup`
     is not null; otherwise nothing is left for this slot.
   - `clarify`: `next` waits for the user. Change no code for this slot.
   - `review`: `next` has a user reply you have not read; read the thread. Set the status before you answer, so a stop
     in between never leaves the pick eligible, and end your answer with the `Read up to reply` line. If it declines
     the pick, `set_status` `resolved`, then `reply` with the `Not applying` line: the `fallback` picks stay in order.
     If it names another variant of the slot, `set_status` `needs-info`, then `reply` with the `Asking about` line,
     saying that you will not apply this one and asking them to choose that variant from the bar (or, when the bar
     shows no chooser for the slot, to send a comment naming the slot and variant): the pick waits, and the
     `fallback` picks wait behind it. If it confirms the pick without doubt, handle it as `apply` (claiming a
     `needs-info` pick with `expectedStatus` `needs-info`) and answer it once claimed. Otherwise `set_status`
     `needs-info`, then `reply` with the `Asking about` line, answering it and asking what they want.
   - `apply`: apply `next` as step 4 says.
   After each status you set here, call `get_slot_picks` again and follow its new answer.
4. To apply `next`:
   - Claim it with `set_status` `working`, with `expectedStatus` the status you last read (`open`, `needs-info`, or
     `working` for your own). If it fails with `status_changed`, change no code: go back to step 3.
   - Look at what the slot renders now, and decide:
     - It renders `next`'s variant directly already (an earlier pick, or an interrupted session, set it): change no
       code below; the `Rendering` reply names that same render as `Before:`.
     - It renders through `Variants`, or renders another variant directly, and `next`'s variant's code is still
       there: the render edit below sets it.
     - `next`'s variant's code is gone, or the slot cannot be found: change no code. `set_status` `needs-info`, then
       `reply` with the `Asking about` line, naming what the slot renders and that the chosen variant's code is no
       longer there.
   - Immediately before the render edit, call `get_slot_picks` again, and only after it read `next` again with
     `get_feedback` as the last read. Go on only while the action is still `apply` with the same `next`, and the item
     is still `working`; otherwise change no code and go back to step 3. Then `reply` with the `Rendering` line and the
     `Before:` line, unless your newest line of those above on it already is that `Rendering` line (an interrupted
     session). Call `get_slot_picks` again: if it no longer gives action `apply` with the same `next`, or the thread
     the reply returned is no longer `working`, change no code and go back to step 3.
   - Render edit: replace the `Variants` element (or the variant it renders directly) with `next`'s variant rendered
     directly from its own code, and change no other file: every other variant's code stays as it is.
   - Verify: run the build and the tests, and run `npx iterbar check` in the app's folder. It lists every slot that
     still has more than one variant (a `variants` object it cannot read statically counts as more than one), and
     this slot must no longer be among them. Other slots it lists are the user's to choose; leave them.
   - Record it: call `get_slot_picks` again and read `next` again, as before the render edit. If it is not the same
     `next` with action `apply`, or the item is no longer `working`, change nothing more and go back to step 3 (a user
     reply that arrived meanwhile sends the pick to `review` there). Otherwise `set_status` `done` with
     `expectedStatus` `working`. If that fails with `status_changed`, never post the `Applied` line: go back to step
     3, which puts the render back and asks or applies the next pick through this same step (the other variants'
     code is all still there). Then `reply` with the `Applied` line and the files you changed. Call `get_slot_picks`
     again: if this pick is not `appliedBy` (a user reply arrived before your `Applied` line, so it does not count),
     go back to step 3, which holds it and puts the render back until you have read that reply.
   - Clean up, only after the pick is applied and only once the user says yes: the collapse is complete without it
     (`npx iterbar check` passes once the slot no longer renders through `Variants`), and the discarded variants'
     code stays until then. Call `get_slot_picks` again; unless `appliedBy` is this pick and the action is `none` or
     `close`, delete nothing and go back to step 3. Then, by `cleanup`:
     - `ask`: `reply` with the `Clean up the other variants?` line, naming the code you would delete (below), and
       delete nothing.
     - `await`: the user has not answered; delete nothing.
     - `answered`: read their reply, `cleanupReply`: the newest user reply after your question. Unless it says yes
       without doubt, delete nothing, answer it with the
       `Read up to reply` line, and leave the code. On a yes, keep the applied variant's code at its own path and under
       its own name; never move or rename it, or move it over the original, since other code may find either by path
       or name. Delete only discarded code used nowhere else in the app: the other variants' components (the original
       included), their imports, the `Variants` import if nothing else uses it, and test or story files written only
       for them. A component another file still uses stays, whether it imports it or finds it by path (a glob, for
       example). Call `get_slot_picks` again right before each deletion, and delete it only while `appliedBy` is
       still this pick, the action is still `none` or `close`, and `cleanup` is still `answered` with the same
       `cleanupReply` (the user's newest reply in the thread is still that yes); once any of these changes (a new pick
       or comment arrived, or the answer changed), delete nothing more and go back to step 3. Run the build, the tests and `npx iterbar check` again, search for
       the deleted variants' names, and `reply` on the pick starting with `Cleaned up.`, saying what was removed, with
       the `Read up to reply` line.
     Then go back to step 3 to close any picks the applied one decided.
5. An applied pick is never applied again: a repeated event for it changes nothing. An interrupted session resumes
   from step 3, judging what the slot renders now. A user reply after the `Applied` line of an applied pick, or on a
   closed or withdrawn pick, never reopens it (an exception to reopening a thread on a reply, above). A reply to your
   `Clean up the other variants?` question (`cleanup` is `answered`) is handled by step 4's clean-up first, including
   after a restart, so its yes is not lost. Answer any other one with the `Read up to reply` line, change no code for it, and if it asks for another variant, say that they choose it from
   the bar (or name the slot and variant in a new comment when the bar shows no chooser for the slot).

Never collapse a slot without an explicit pick from the user.
