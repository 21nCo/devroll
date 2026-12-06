---
name: iterbar
description: Iterate on a web UI with the user through Iterbar, a dev bar that collects comments on page elements and choices between variants. Use when a user asks for several variants of a component or section to compare, to work through or wait for Iterbar feedback, to answer comments left in the dev bar, or to keep a chosen variant and remove the others.
---

# Iterbar

Iterbar lets the user look at a running dev page, switch between variants of a section, point at an element and leave
a comment, or pick a winning variant. You read that feedback, change the code, and answer in the same thread; the
user sees your replies and statuses live in the bar.

You reach Iterbar only through the `iterbar` MCP server's tools. Never read or write `.iterbar/` yourself, except to
open an attachment file whose `path` a tool gave you.

## Prerequisites

1. The `iterbar` MCP tools are available (`list_feedback`, `get_feedback`, `get_batch`, `reply`, `set_status`,
   `list_slots`, `wait_for_feedback`). If they are not, stop and ask the user to add the server; see
   [references/setup.md](references/setup.md).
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
a comment that chooses a winner for a slot) is a choice: handle it only under "Collapse to a chosen variant" below.
The steps here and under Batches never claim a choice, change code for it, set it done or resolved, or reopen it on a
reply, and a later choice never replaces an earlier one.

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
   it returns, whatever its status, resolved and done ones included, using the replies each item carries: handle
   `open` and `working` items (an earlier session left those unfinished), and answer any user reply that no later
   agent reply answers, judged by what the replies say, not by who wrote last. A user may have replied after an
   earlier session read the thread and before it replied; that reply comes before the agent's, yet nobody has
   answered it. A user can also reply on a thread after it was resolved, and the reply leaves its status unchanged.
   Such a reply on a resolved or done thread reopens it: `set_status` `working` and handle it like new feedback. A
   thread whose user replies are all answered needs nothing. For that check, call `get_feedback` only when you need an
   item's detail, with `includeAttachments: false` unless you need its screenshot or evidence.
   To pick up what arrived while you worked, call `list_feedback` again without filters and with your latest
   `cursor`: its `events` say what arrived since that cursor (`created` items and `user_reply` answers), and the
   cursor it returns moves past them. Never take work from a filtered listing: it hands your cursor back unchanged,
   so the next wait returns its items again even after you have handled them.
2. For each item, `get_feedback`. Use `target.sourceLocation` (project-relative `path:line:column`), the selector,
   the text excerpt, the screenshot and `activeVariants` to find exactly what the user meant. A comment applies to
   the variant that was active when it was sent (`activeVariants`); change that variant, not the others, unless the
   user asks otherwise. The evidence attachment holds network, WebSocket, and masked console and error events from around that moment;
   read it when the comment is about broken behavior.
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

### Batches

The user can collect several comments in the bar's draft tray and send them together. Every item of such a batch has
the same `batchId` (items sent on their own have none). When a `created` event brings an item with a `batchId`, or the
first listing of a session shows unfinished (`open` or `working`) items with one, work through that batch's unfinished
items as one change instead of item by item; leave its items that are already done alone. A later user reply on one item of a batch is about
that thread only: handle it like any reply, without reopening the rest of the batch.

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
2. First set aside every choice in the batch (see "Collapse to a chosen variant"), before any `set_status`: the steps
   below never claim a choice, change code for it, reply on it or set its status, and you handle each one under that
   section after the batch (rules 1 and 3 never change a withdrawn or finished choice's status). This holds over
   `get_batch`'s general description, and for `supersededBy` links too, which mean the user sent a comment again
   (perhaps edited). When an entry or the copy its link names is a choice, the link has only this route:
   - Both are choices: the link changes nothing; each is a separate waiting choice under that section's rule 2.
   - Only the entry is a choice: the user sent it again without the choice, so it is never applied (rule 3).
   - Only the copy named is a choice: handle that choice under that section only. Read the entry again with
     `get_feedback`; only if it is still `open` or `working`, reply on it that it was sent again and set it
     `resolved`. Leave a withdrawn (archived, resolved, done or deleted) entry and its thread as they are.

   Then `set_status` `working` on every other unfinished item of the batch (leave items already done alone), each with
   `expectedStatus` the status `get_batch` gave it; one that fails with `status_changed` is read again first. An entry
   whose link joins two comments that are not choices is an earlier copy: act on the copy it names, and
   on this one reply that it was sent again and set it `resolved`. Judge the newest copy against the code as it is now:
   if the code already does what it asks (an earlier copy you finished may have done it), reply that it is done and
   set it `done`; otherwise make the change.
3. Make the changes.
4. For each item you worked on: read it again with `get_feedback` (`includeAttachments: false`), `reply` with what you changed for
   that comment, and `set_status` `done`, or ask and set `needs-info` for that item alone.
5. The batch's items also arrive as separate `created` events; once you have handled the batch, treat those events as
   handled.

When nothing new is left, call `wait_for_feedback` with the latest `cursor` (from the unfiltered `list_feedback`
or the previous wait). It returns when a user sends new feedback or replies in a thread:

- `outcome: "feedback"`: handle each item in `items`; `events` says whether it is new (`created`) or has a new user
  reply (`user_reply` with its `replyId`). Continue with the returned `cursor`.
- `outcome: "timeout"`: nothing arrived. Wait again with the returned `cursor`, or stop.

Before you stop, call `list_feedback` without filters and with your latest cursor once more, and handle what it
returns: a user reply sent after you last read a thread arrives there. Then tell the user you are stopping.

Always pass the most recent cursor, to `list_feedback` as well as to `wait_for_feedback`, so nothing sent while you
were working is missed. Never start over without one once you have it. A filtered `list_feedback` is only for
looking something up. Your own replies and status changes never end a wait. The default timeout is 300 seconds and
the maximum 1,800; if your client gives up on long tool calls, use a shorter `timeoutSeconds` and wait again.

Events are delivered at least once: after a very large burst, or when a wait's timeout cuts its cursor upkeep short,
an event you already got can come back, from either tool. A `created` event is identified by its `feedbackId` and a
`user_reply` event by its `replyId`: remember the ones you have handled (a user reply you read and answered counts)
and skip an event you already handled. Any other event is new, including a user reply that arrived while you were
working, even when your own reply now comes after it: read the thread with `get_feedback` and handle it. The same
check covers an item you acted on after a filtered lookup showed it.

If any tool fails with `daemon_unavailable` during the loop, the user stopped the dev server or daemon. Tell them to
run `iterbar dev` again; keep your cursor, and continue with it once it is back. A failed wait may carry a newer
`cursor` next to its error; use that one when it does.

## Collapse to a chosen variant

The user picks a winner with a `choose_variant` feedback item (`choice: { slot, variant }`, with an optional note in
`text`), which the bar's "Choose … as the winner" button under a slot's variants sends, or says so in a comment. Apply
a choice only when it is the one unambiguous choice for its slot; in every other case change no code and ask the user.
A `needs-info` choice keeps waiting, and blocks every other choice for its slot (rule 2), until the user archives it,
so every reply with which these rules set a choice, or a comment that chooses a winner, to `needs-info` also asks the
user to archive it before they choose again from the bar.

A slot is the `Variants` element that renders on the item's `pageUrl` under the name `choice.slot`; slot names are
unique only within a page. A slot's choices are the ones recorded on its page, and also those recorded on any other URL
that you find renders the same `Variants` element (a query string the app ignores, for example). These rules decide,
before any edit, whether a choice can be applied:

1. A choice is a `choose_variant` item, or a comment whose own text and element name exactly one slot and one variant
   without doubt. For any other comment that chooses a winner, change no code. Read it again with `get_feedback`;
   only if it is still `open` or `working`, `reply` asking which slot and variant the user means, then `set_status`
   `needs-info`. A withdrawn (archived, resolved, done or deleted) comment keeps its status, and you reply on it only
   to answer a user reply as rule 3 says.
2. Act only on a choice that is `open`, or your own `working` one while its slot still renders through `Variants`
   (nothing edited yet), whose thread has no user reply (rule 3), and that is the only `open`, `working` or
   `needs-info` choice, of either kind, for its slot. To find them, look up both `kind: "choose_variant"` and
   `kind: "comment"` with `list_feedback`, as lookups only, keeping your cursor, and count every comment that chooses a
   winner for that slot. When there is more than one, change no code for any of them. On each, `reply` that several
   choices wait for this slot and ask the user to archive every one of them, the one they want included, and then
   choose once more from the bar (unless an agent reply there already says so), then `set_status` `needs-info`.
3. Never act on a `needs-info` choice or on replies in a choice's thread. Such a choice waits until the user withdraws
   it (archives it in the bar); a new choice never clears it. A choice whose thread has any user reply is never
   applied, even after an agent reply answered it. A user reply never makes a choice again or reopens it as `working`, whatever its status (an exception
   to reopening a thread on a reply, above): change no code for it, and answer a reply no agent reply answers by saying
   that to choose they archive this choice and send a new one from the bar. Then, only if the choice is `open` or
   `working`, `set_status` `needs-info`; leave a withdrawn (archived, resolved, done or deleted) choice's status as it
   is. A choice whose `supersededBy` (from `get_batch`) names a copy that is not a choice is never applied either:
   read it again with `get_feedback` and, only if it is still `open` or `working`, `reply` that it was sent again
   without the choice, so you will not apply it, and that to choose they archive this choice and then send a new
   choice from the bar, then `set_status` `needs-info`.
4. If the slot no longer renders through `Variants` (collapsed by hand, or by an earlier session that stopped), change
   no code and delete nothing. This includes your own `working` item. `reply` naming the variant the code keeps and any
   discarded variant's code that remains, then `set_status` `needs-info`.
5. If more than one `Variants` element named `choice.slot` can render under the item's `pageUrl` (`pageUrl` has no
   fragment, so different hash routes or views count), change no code: `reply` naming where each one renders, then
   `set_status` `needs-info`.
6. To apply a choice:
   - Claim it with `set_status` `working`, with `expectedStatus` the status you last read (`open`, or `working` for your
     own). If it fails with `status_changed`, change no code: the choice was withdrawn or claimed meanwhile.
   - Immediately before the first edit, look up the slot's choices again (both kinds), and only after both lookups read
     the item again as the last read: with `get_feedback`, or, for an item with a `batchId`, with `get_batch`
     (`includeAttachments: false`), whose entry for the item gives its status, thread and current `supersededBy` in
     one read. If the item is withdrawn (no longer listed or in its batch, or archived, resolved, done or deleted) or
     no longer `working`, change no code and stop: do not reply or set its status again.
     If its thread now has a user reply, or its `supersededBy` now names a copy that is not a choice, change no code
     and handle it as rule 3 says. If another choice for the slot now waits, change no code, then `reply` and
     `set_status` `needs-info` as in rule 2.
   - Replace the `Variants` element with the chosen variant rendered directly from its own code, and change no other
     file yet: every discarded variant's code stays as it is.
   - Immediately before changing or deleting any discarded variant's code, look up the slot's choices again, then read
     the item again as the last read, the same way (`get_batch` for an item with a `batchId`). If the item is withdrawn or no longer `working`, change and delete nothing more, and do not reply or set its status
     again. If its thread now has a user reply, its `supersededBy` now names a copy that is not a choice, or another
     choice for the slot now waits, change and delete nothing more: `reply` with the variant the code now renders and
     that the discarded variants' code is still there (answering the user's reply, or saying it was sent again without
     the choice, as rule 3 says), then `set_status` `needs-info`.
   - Otherwise, keep the chosen variant's code at its own path and under its own name; never move or rename it, or
     move it over the original, since other code may find either by path or name. Delete only discarded code used
     nowhere else in the app: the other variants' components (the original included), their imports, the `Variants`
     import if nothing else uses it, and test or story files written only for them. A component another file still
     uses stays, whether it imports it or finds it by path (a glob, for example). Run the build and the
     tests, search for the deleted variants' names, and run `npx iterbar check` in the app's folder: it lists every
     slot that still has more than one variant (a `variants` object it cannot read statically counts as more than
     one), and the collapsed slot must no longer be among them. Other slots it lists are the user's to choose; leave
     them. Then `reply` with what was kept and removed, and `set_status` `done`.

Never collapse a slot without an explicit choice from the user.
