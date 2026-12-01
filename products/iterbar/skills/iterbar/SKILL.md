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

Work in a loop, one feedback item at a time, oldest first:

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
3. `set_status` to `working` before you change code.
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
2. `set_status` `working` on every unfinished item of the batch (leave items already done alone). An entry with
   `supersededBy` is an earlier copy of a comment the user sent again (perhaps edited): act on the copy it names, and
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
`text`), which the bar's "Choose … as the winner" button under a slot's variants sends, or says so in a comment.

These terms mean the same everywhere in this section, and every rule below uses them as defined here:

- **Choice**: a `choose_variant` item, or a comment that chooses a winner. A winner chosen in a comment is a choice
  too, and every rule below applies to it, with its slot and variant read from its text and its element. If the
  comment does not name one slot and one variant without doubt, change no code: `reply` asking which slot and variant
  they mean, and `set_status` `needs-info`, as for any ambiguous comment. Wherever these rules look up the choices
  waiting with `list_feedback` and `kind: "choose_variant"`, also look up `kind: "comment"` (a lookup only; keep your
  cursor) and count each comment that chooses a winner as a choice for its slot: it is grouped with the slot's other
  choices and ordered with them by its time. An item's own status is always read from the lookup of its own kind:
  `kind: "comment"` for a comment choice, `kind: "choose_variant"` for the others.
- **Winner**: a `choose_variant` item always keeps its `choice`. The user's latest reply in a comment choice's thread
  (read it with `get_feedback`) that names or corrects the slot or variant decides that choice's slot and variant,
  whether or not an agent reply has handled it, never the variant the comment first named; when that reply still
  leaves doubt, ask again as above.
- **Handled reply**: an agent reply (yours or another client's) handles a user reply when it applies the choice, asks
  the user something further about it, tells them the chosen variant's code was removed (rule 3) or answers their no
  that the code stays as it is (then only a pending `set_status` `done` is left to finish); one that only answers
  another question in the user's reply or acknowledges it does not. Judge this by what the replies say, not by their
  order or author. A user may also reply after an agent read the thread and before its question or `needs-info` reply,
  which leaves that reply unhandled.
- **Deciding reply**: a user reply no agent reply has handled that names or corrects the slot or variant of a comment
  choice, or says yes without doubt to the agent's outstanding question about applying a winner already explicit in
  the choice or its thread (rule 3's question whether they want the chosen variant back, which rule 1 asks too, or any
  later question about that winner). The slot and variant carry forward unless that reply changes them. None of these
  is a deciding reply: a bare acknowledgement that answers no outstanding question about the winner; a reply a later
  agent reply already handled (one an agent applied before rule 3 set the item `needs-info`, for example), even when
  it names a slot and variant; a no, or any answer that declines the pending winner action. When the user answered
  the agent's question more than once, only their latest answer counts: a later yes decides, and a later no takes back
  an earlier yes.
- **Choice time**: a choice's `createdAt`, except that a choice a user reply decided takes that reply's `createdAt`:
  its deciding reply, or, once an agent handled it, the latest yes or correction the choice was taken up or applied on
  (a comment choice's latest correction always counts). Wherever these rules order choices (newest, newer, older,
  latest), they use this time. On a tie, a `choose_variant` item counts as newer than a comment, and otherwise the one
  `list_feedback` lists later (it lists oldest first) is the newer one.
- **Withdrawn**: the latest lookup of its own kind no longer lists the choice, or shows it archived, resolved or
  deleted. One the user archived, resolved or deleted stays withdrawn: change no code for it, and never `reply` on it
  or set its status again.
- **Declined**: a choice that is not withdrawn, where the user's latest answer to the agent's question about its
  winner is a no. Unless it is already `done`, end it with no code change: `reply` that the code stays as it is unless
  an agent reply already answered that no, then `set_status` `done`. It is never applied, and it replaces nothing.
- **Actionable**: a choice that is neither withdrawn nor declined and whose status is `open` or `working`, or is
  `needs-info` with a deciding reply. A `needs-info` choice without one waits for the user: change nothing for it. The
  rules below act only on actionable choices, and only an actionable choice counts as newer, replaces another or keeps
  its variant from deletion. The pre-edit check's claim takes a `needs-info` one up again as `working`.
- **Applied**: a choice is applied when step 5 of applying a choice finishes it, on any path below, or when rule 3's
  last bullet finds its variant already the one the code keeps. A withdrawn, declined or `needs-info` choice is not
  applied. Older choices for a slot are resolved as replaced only as its newest is applied, before the newest is set
  `done` (rule 2), so a session that stops in between leaves the newest `working` and resumes it.

A slot can have more than one choice waiting: the user may choose again before you act, and a send the bar could not
confirm may have been filed as well. Only the newest actionable choice for a slot counts, so choices are the exception
to oldest first. Slot names are unique only within a page: a slot is the `Variants` element that renders on the item's
`pageUrl` under the name `choice.slot`. `pageUrl` has no fragment (`#…`), so when more than one `Variants` element
named `choice.slot` can render under it (on different hash routes or views, for example), a choice cannot be tied to
one element: change no code, `reply` naming where each of those elements renders, and `set_status` `needs-info`. Never
group or supersede such choices against each other. Before you collapse anything:

1. Finish your own interrupted collapses first. Among the choices waiting (`list_feedback` with `kind:
   "choose_variant"`, a lookup only; keep your cursor), take each of your own actionable `working` items whose slot no
   longer renders through `Variants`. Finish its collapse only when the variant the code keeps is this item's
   `choice.variant`: you replaced the element and stopped before the cleanup. Run the pre-edit check below on it, then
   steps 3 and 4 of applying a choice, `npx iterbar check` included, then step 5's `reply` and `set_status` `done`.
   When the code keeps the variant of a newer actionable choice for the slot, you were applying that one: change
   nothing on this item and finish that one (its step 5 resolves this item as replaced). When the code keeps another
   variant (the slot was collapsed by hand to it), change no code and delete nothing: `reply` with the variant that is
   kept, then `set_status` `needs-info`, as in rule 3's first bullet. Once a reply decides the item (as above) with a
   yes to bringing its variant back, leave it to rule 3's first bullet, which brings it back. Never resolve such an
   item as replaced, even when a newer choice for its slot waits; the pre-edit check and the next rules handle that
   newer choice.
2. Look up every choice still waiting with `list_feedback` and `kind: "choose_variant"` (a lookup only; keep your
   cursor), end each declined one as Declined says, and take the actionable ones. Group them by slot: by `pageUrl` and
   `choice.slot` together, and also put choices from different URLs in one group when you find they render the same
   `Variants` element. Choices for different elements are independent, even with the same slot name: apply each of
   them. For a slot with more than one actionable choice, apply only the newest by choice time. Never apply an older
   choice, even one that arrived or was listed first. Leave the older ones as they are until the newest is applied: as
   step 5 of applying it (or rule 3's last bullet) finishes it, after its `reply` and before its `set_status` `done`,
   look up the slot's choices again and, on each one that is still actionable and older than the newest by the choice
   time it had when it was claimed (a correction to the newest that came later does not count), `reply` that a later
   choice (name its variant) replaced it, unless an agent reply there already says so, then `set_status` `resolved`.
   If the newest ends any other way (withdrawn, declined or `needs-info`), it replaced nothing: never reply so, and
   group the slot's choices again from a new lookup, where it no longer counts. A `created` event that later brings
   one of those older items is handled.
3. If the slot no longer renders through `Variants` (it was collapsed, by you or by hand), never put `Variants` back.
   Take the first of these that applies:
   - The variant it keeps is not the chosen one. Unless a reply decides the item (as above) with a yes to bringing
     the chosen variant back, change no code: `reply` with the variant that is kept, then `set_status` `needs-info`
     (ask whether they want the chosen variant back). A newer choice that stopped the cleanup of your own interrupted
     collapse lands here, and its variant's code is still there. After such a reply, bring the chosen variant back
     while its code is still in the project: run the pre-edit check below on the item, render the chosen variant
     directly in place of the kept one (as step 2 of applying a choice does, never through `Variants`), then steps 3
     to 5 with the kept variant as a discarded one. When its code is gone, change no code: `reply` that it was
     removed, then `set_status` `needs-info`.
   - A discarded variant's component, import, test or story remains: the slot was collapsed by hand and not finished,
     so finish it. Run the pre-edit check below on the item (it claims an actionable item), then step 3 of applying a
     choice (delete those leftovers) and step 4's checks, `npx iterbar check` included, before step 5's `reply` and
     `set_status` `done`.
   - Otherwise it is already collapsed: nothing of a discarded variant remains. Change no code: claim the item as step
     1 of the pre-edit check says (stop on it if that fails), `reply` with the variant that is kept, resolve the
     slot's older choices as rule 2 says, then `set_status` `done`: the item is applied.

The pre-edit check comes before every edit or deletion for a choice, on every path: applying it, finishing your own
interrupted collapse (rule 1) and finishing a hand collapse (rule 3). Never edit code for an item that has not passed
it:

1. Claim the item: `set_status` `working` only while it is actionable, judged from the latest lookup of its own kind
   and, for a `needs-info` item, its thread read with `get_feedback`. If it is not, change no code and stop on it: end
   a declined one as Declined says, and leave a withdrawn one, or one that waits for the user, as it is.
2. Immediately before the first edit or deletion, look up the slot's choices again with `list_feedback` and
   `kind: "choose_variant"`, and `kind: "comment"` as well (lookups only; keep your cursor), then read this item again
   with `get_feedback`. If either read no longer lists it or shows it archived, resolved, deleted or no longer
   `working`, the choice was withdrawn: change no code, do not reply or set its status again, and stop on it. If a
   user reply since you last read the thread changes a comment choice's slot or variant, change no code and take it up
   again from rule 2 with the choice it names now; if the item is now declined, change no code and end it as Declined
   says; if it leaves the choice in doubt, change no code and ask as above.
3. In that lookup, only a newer actionable choice for the slot counts. A newer choice that is not actionable
   (withdrawn, declined, or waiting for the user) replaces nothing: ignore it. While the slot still renders through
   `Variants` (nothing edited yet), a newer one takes this item's place: change no code, leave this item as it is (no
   `reply` and no status write yet), and apply the newest choice instead, from step 1 of applying a choice. This item
   is resolved as replaced only as rule 2 says, once the newest is applied; if the newest ends any other way, group
   the slot's choices again from a new lookup. Once the slot no longer renders through `Variants` (rules 1 and 3), a
   newer one that names this item's variant changes nothing: go on. One that names another variant stops the cleanup:
   delete nothing, `reply` with the variant the code keeps and that a newer choice for that variant waits, then
   `set_status` `needs-info`. Never resolve this item as replaced; rule 3's first bullet then handles the newer
   choice.

To apply the newest choice for a slot:

1. Run the pre-edit check on the item: it claims the item and looks up the slot's choices again just before you edit.
2. Replace the `Variants` element with the chosen variant rendered directly. If the chosen variant is not the
   original, move its code to where the original lived and give it the original's name, so imports elsewhere keep
   working.
3. Delete the other variants' components, and remove the slot's leftovers: imports, the Variants import if nothing
   else uses it, and test or story files written only for the discarded variants. Delete only code used nowhere else
   in the app: a component that another file still imports stays. Never delete a variant that an actionable choice for
   the slot names, unless that choice is older than this one (rule 2 resolves it as replaced once this one is
   applied), nor one that a newer choice waiting for the user names (`needs-info`, neither withdrawn nor declined,
   such as rule 3's question whether they want it back).
4. Check that the project still builds and its tests pass, and that nothing else referenced the deleted variants
   (search for their names). Run `npx iterbar check` in the app's folder: it lists every slot that still has more
   than one variant (a `variants` object it cannot read statically counts as more than one), and the collapsed slot
   must no longer be among them. Other slots it lists are the user's to choose; leave them.
5. `reply` with the variant that was kept and what was removed, then resolve the slot's older choices as rule 2 says,
   and only then `set_status` to `done`: the choice is applied.

Never collapse a slot without an explicit choice from the user.
