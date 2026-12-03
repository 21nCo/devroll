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

   Then `set_status` `working` on every other unfinished item of the batch (leave items already done alone). An entry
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

The user can choose a winner with the bar's `choose_variant` item or in a comment. This section governs
choices, including replies and replacement. The general comment and batch steps only route choices here.
The non-replacement rule in Iterate on comments applies to that loop and Batches. A later choice may
replace an earlier decision only under this section, after application.

1. **Identify the choice and slot.** A `choose_variant` item supplies its slot and variant. For a comment,
   use its text and element, with corrections from the user's thread. A slot is the actual `Variants`
   element on the item's `pageUrl`. Group URLs that render the same element. If a hash-free URL and slot
   name can identify several elements, change no code and ask where each choice applies. Follow the same
   rule if a hand collapse leaves the original element's identity uncertain. For a live item whose winner
   is unclear, re-read it, ask one specific question in `reply`, then set `needs-info`. Keep an existing
   unanswered question if it still applies.

   A **decision** is the explicit choice on the item, updated by the user's latest relevant answer.
   A correction can change a comment choice's slot or variant. An unambiguous yes confirms only the
   winner and action named in the agent's outstanding question, including a request to restore a variant.
   An answer that only permits or declines takeover leaves the winner decision and its deciding reply ID
   and time unchanged. Use that answer for ownership only. An explicit change of winner is a new decision.
   When the intended winner is unclear, ask about the slot or variant before asking permission to
   apply it. Unless the user explicitly declines the choice, a no to a guessed winner or to a question
   that mixes clarification with permission leaves the item awaiting clarification. Ask the user to
   identify the slot, the variant, or both, depending on what is still unclear.
   A no to a question solely about applying or restoring an already unambiguous winner declines that
   decision. Finish it under rule 3 and keep any earlier replacement
   record as historical evidence. A no about takeover never closes the winner choice. If the user answers more than once,
   use the latest answer. Acknowledgements and unrelated remarks leave the decision as it was.
   An ambiguous answer requires a new question.
   A reply already handled cannot start another application. Judge handling by what the agent reply
   actually answers, and cite the user reply ID when asking a follow-up or recording an outcome.
   A claim record does not itself handle its deciding reply. That decision stays eligible under
   rule 2 until an outcome, withdrawal, or newer answer ends it.
   Use the deciding reply's `createdAt` as the decision time, or the item's `createdAt` for an
   uncorrected choice without a deciding reply. For equal timestamps, compare the store sequence
   encoded in the deciding reply ID or, for an uncorrected choice, the feedback ID. At the same
   timestamp, rank IDs with a store sequence ahead of those without one. Within the first group,
   compare the fixed-width sequence after the last underscore, highest first. Break any remaining
   tie by feedback ID, highest first.

2. **Find the newest actionable choice.** Look up both `kind: "choose_variant"` and `kind: "comment"`
   with `list_feedback`, keeping your cursor and including every status. Read the threads of the relevant
   items, including terminal items that may record an applied winner. At startup, check for a
   final outcome reply with a pending status write, even on `needs-info` with no unhandled reply.
   An outcome recorded to preserve a terminal status needs no status write.
   Re-read the item and verify that the final reply still describes this exact outcome. For an
   application or hand collapse, confirm the recorded render. For a decline, confirm the same
   declining reply and decision and use rule 3's status check. For a resend, confirm the same link
   to a non-choice. Declines and resends do not need render evidence. If the item is withdrawn,
   already done, or has a newer unanswered decision, leave its status alone. If the evidence still
   matches and no newer answer changed the decision, finish only the status write. This bookkeeping
   does not apply a winner or supersede choices.
   Use the same definition everywhere:
   an **actionable** choice has an unambiguous decision, is neither withdrawn, declined nor resent as a non-choice,
   and is `open` or `working` on that decision, `needs-info` with an unhandled deciding reply, or `done`
   with a later unhandled reply that unambiguously changes the intended winner or explicitly answers
   an outstanding question about it. A later unhandled reply that explicitly instructs you to apply
   or restore the same unambiguous winner after a recorded decline also starts a fresh decision,
   even with no outstanding question. Use that reply's ID and time to rank it. If the slot still
   renders through `Variants`, use the usual rechecks and claim before applying it (rules 5 and 6).
   If the slot is already collapsed, follow rule 4. An acknowledgement, a bare yes to the closed
   question, or a reply already handled leaves the recorded decision intact.
   Rank a `working` choice's unambiguous, unhandled correction even when its claim still names
   the previous decision. Do not fall back to an older choice while the latest correction awaits
   a safe claim.
   An agent-replaced `resolved` item follows the same fresh-decision rule, using its replacement
   record to identify which earlier decision ended. Read the applied history before taking up a new decision on a finished item (rule 4).
   An ambiguous or missing answer remains pending. A claimed decision that already has an applied
   record only has its remaining bookkeeping and safe cleanup to finish.

   Apply only the newest actionable choice for the slot. When it belongs to another agent's unfinished
   work, leave the slot alone. Recover ownership from your original session or saved session notes.
   Save a unique claim token in those notes before posting the claim. Save the token and reply ID
   in your session notes before attempting the status write. If interrupted before saving the reply ID,
   find the claim by the saved token. Shared MCP client names prove no ownership.
   For the same exact decision, the earliest claim receipt in store order is current. A later receipt
   can take its place only by naming the current claim, following the confirmation below. If several
   receipts name the same predecessor, use the first such replacement. If the order is unclear,
   leave the slot alone and ask.
   When ownership is uncertain, leave the code and status alone. Tell the user what currently
   renders and ask them to confirm both the intended winner and that the earlier work has stopped.
   In the question, identify the current claim by its token and reply ID, or state that no claim
   receipt exists. Only after the user explicitly confirms both, recheck the decision and claimed
   work (rules 4 and 5). The claim must still match the one in the question. If it changed, ask
   again. If it is still current and no applied replacement exists, use rule 6 to record a new claim
   that names the earlier claim it replaces. An agent whose claim was replaced must stop editing.
   For a corrected `working` choice, verify ownership of the earlier claim or obtain the same
   explicit stop confirmation before taking a new claim for the corrected decision. Record the
   new decision and the claim it replaces. The old claim never authorizes the new edit.
   When a choice is declined, withdrawn, or left waiting for an answer, read both kinds again and
   regroup. That choice replaces nothing.

3. **Handle terminal items and resends.** A withdrawn choice is archived, deleted, missing from a fresh
   lookup of its own kind or batch, or `resolved` without an agent replacement record. Leave its
   code, thread and status untouched. A replacement record on a resolved item ends only the
   recorded decision. A newer unhandled correction stays eligible under rule 2, even when it
   arrived before the status write. Answer unanswered user questions on live, done and
   agent-replaced threads, including questions that do not decide a winner. Explain the outcome
   and how to choose again, keeping the status unless a fresh decision calls for work. Before
   ending a declined choice, re-read it. If still declined and `open`, `working` or `needs-info`,
   reply that the code stays as it is, citing the declining reply ID. After posting that acknowledgement,
   re-read the item with `includeAttachments: false`. Set `done` only if it is still `open`, `working`
   or `needs-info` and the same decline is still current, matching both the decision and declining
   reply ID. If it was withdrawn or has a newer answer that changes the decision, leave its status
   alone. For a fresh decline on a still-`done` or agent-replaced `resolved` item, acknowledge the
   same exact decline and cite its reply ID.
   Preserve its status and earlier replacement receipt, and record that this outcome needs no
   status write. If that answer was already recorded, finish only any pending status update.
   A decline never replaces another choice. A `done` item without evidence of a new decision keeps
   its status.

   For an item with `batchId`, read it with `get_batch` and `includeAttachments: false`. If
   `supersededBy` names a copy that is no longer a choice, leave the old choice unapplied. On an
   `open` or `working` item, explain that the resend omitted the choice and a fresh choice is
   needed. Re-read it and set it `done` if it is still a live resend made without the choice.
   Finish only the status write if the explanation is already recorded.
   A reply cannot make this resent item actionable. Leave a withdrawn or finished item alone.
   Between two choices, the link alone does nothing. Rule 2 still groups and orders them.

4. **Recover from interruptions.** Use an agent reply that records an **applied winner** as evidence
   of application. That reply names the slot and its source location, the feedback ID, the exact
   variant rendered, the decision time, and the deciding reply ID when there is one. Write it only
   after your edit was verified. A decline, a reply acknowledging a hand collapse, or `done` by
   itself is never an applied record. Consider a listed applied record for the same element in any
   status, including one the user archived after the application. Read that record as evidence only,
   and verify that the code keeps the recorded variant. Read the
   record's actual winner and decision time. Later replies are separate pending feedback until
   applied, even when they correct the same item.

   Before recovering a claim, check for a completed replacement by comparing applied records with
   the claim's recorded decision. Compare them also before starting an older unclaimed decision.
   If a later applied winner replaced that decision, use rule 6's rechecks to resolve the older
   decision as replaced without restoring it or editing its code. If the older item now has a newer
   pending decision, leave its status alone and handle that decision from rule 2. If your own claim
   still matches the code and its exact decision is still newest, finish the interrupted collapse.
   A claim record names the slot and location, winner, decision time, deciding reply ID and unique
   claim token, and says what the code rendered before the edit. Use that evidence to distinguish an
   interrupted edit from a hand collapse. When an owned earlier edit is verified and a newer correction
   wins, keep both variants recoverable and apply the correction under a new claim. If unsure whether
   the earlier edit produced the current render, change no code and ask.

   If a newer actionable decision explicitly chooses a different variant after a completed agent
   collapse, verify that the current render matches the applied record for the same element. With
   that match, an explicit choice to apply or restore the variant authorizes the switch without
   another confirmation. Use the shared switch steps below for the new decision. If the render
   differs from the record, follow the hand-collapse path only if you can verify a hand collapse.
   If the render's origin is uncertain, ask before editing.

   If the slot was collapsed by hand and keeps the chosen variant, verify it and run the safe cleanup
   below for leftovers. Use a separate hand-collapse record identifying the kept render and its
   location, and verify the current render against it before each deletion. Apply the same
   protection for any actionable or pending choice. Record it as hand-collapsed, and replace no
   older choices on its account. After safe cleanup, use rule 6's final reply and status check to
   finish this exact satisfied choice.
   If a hand collapse keeps a different variant, explain what the user is already seeing. Ask whether
   to restore the chosen one unless a fresh explicit apply or restore instruction under rule 2 already
   authorizes it. This includes an older choice still open after a hand collapse. With that fresh
   instruction or the user's explicit yes to your question, use the shared switch steps below.

   For either kind of collapse, render the requested variant directly from its existing code after
   the usual rechecks and a fresh claim (rules 5 and 6). If that code is unavailable, ask rather than
   reconstructing it. Verify and record the application under rule 6 for the new decision.
   Keep each variant at its own path and under its existing name.

5. **Recheck before each change.** For the slot, look up both kinds again, using the same actionable
   definition as rule 2. Then read the item itself last, with `get_feedback` and
   `includeAttachments: false`, or a single attachment-free `get_batch` read for a batched choice.
   Before claiming, setting `working`, editing, restoring, recording an application, or deleting
   code, verify the item's status, its decision and reply ID, and any resend link against the work
   you intend to do. If you claimed it, also confirm the current claim is still yours.
   Stop silently if withdrawn. If its decision changed or a newer actionable choice now leads,
   stop editing and regroup from fresh reads. During an interruption, keep the current render and
   all candidate code intact until a current decision authorizes further work.

6. **Apply and finish.** After rule 5, write and read back the claim record from rule 4.
   Recheck again under rule 5 after reading it back, before setting the selected item `working`.
   If interrupted after the claim reply, use the same claim token and resume the status write
   only after the same fresh recheck. Recheck before replacing the element.
   Keep the chosen variant at its own path and under its existing name. Never move it over the
   original. Render it directly, keeping the original and other variants recoverable at this stage.
   Build and test the app, and run `npx iterbar check` in its folder. Verify this slot is collapsed to
   the recorded winner.
   Leave other slots for the user's decisions.

   After verification and a fresh recheck, write the applied record first. Only after reading that
   record back may you resolve older actionable decisions as replaced. Re-read each older item
   immediately before updating it, compare against the **applied** decision time, and confirm it
   still represents the same older decision. Compare equal decision times by the same store sequence
   rule as rule 1. The replacement reply may answer the exact unambiguous correction you compared.
   Never resolve an item with a changed decision or a correction that still needs clarification.
   Reply with a replacement record naming the older decision time and deciding
   reply ID, and the applied winner and its applied record. Re-read the older item and confirm the
   same decision and live status once more before setting it `resolved`.
   If interrupted between those writes, re-read and finish the pending status update without
   duplicating the reply. Recheck that the applied record and current render still match before
   each replacement. For cleanup, verify the applied record or the separate hand-collapse record
   and confirm the current render matches it.

   Before each deletion, use rule 5 and the same actionable definition as rule 2 for the entire slot.
   Keep every variant an older actionable choice needs recoverable until the newer one is recorded
   as applied. Keep every variant any still-actionable or pending choice may need, including an
   original component or a candidate whose clarification is unanswered. If you cannot determine
   what a pending choice might need, keep the potentially affected code. A withdrawal or failed
   application before the record leaves the older choices usable. After the guard, remove only
   discarded components, imports, tests or stories that no other code uses, including uses by path
   or glob. Search for references to the discarded names and paths after cleanup, then verify the
   build, tests and `npx iterbar check` again. Re-read the item, then record what was kept and
   removed for this exact decision unless that final reply is already present. On restart, reuse
   the final reply when it describes the same completed cleanup. Re-read before setting `done`
   and finish only the decision you actually handled.

Never collapse a slot without an explicit choice from the user.
