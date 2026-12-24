---
name: diffpanel-review
description: Run a decision review through Diffpanel. Publish a review of proposed decisions, post the "Review in Diffpanel" link where the ask lives (an Orca item, a Linear issue, a PR or a chat), act on the owner's decisions as they arrive, report progress, and after Submit post the one-line summary and resolve the ask. Use when you need the owner to choose between options, approve a plan, or triage findings before you act.
---

# Diffpanel Review

Ask the owner for decisions through a review on their own machine, then act on what they decide. Diffpanel never writes where the ask lives; you do, with the tools your harness gives you for that place.

Never put secrets in a review: no tokens, keys, passwords, connection strings or private credentials, in any field, excerpt or reply. Leave them out or describe where they live.

## Prerequisites

The Diffpanel MCP server must be connected (`diffpanel mcp`). Its tools are `add_assets`, `publish_review`, `get_decisions`, `wait_for_decisions`, `list_reviews`, `mark_working`, `mark_applied`, `reply` and `backup_status`. This skill does not call `backup_status`, which records the steps of backing up an export for the Export sheet. If any tool this skill calls is missing (every tool above except `backup_status`), stop and ask the user to connect the Diffpanel MCP server. It starts `diffpanel serve` itself when no daemon answers.

## 1. Shape the request

Build one `diffpanel.review/1` JSON request. `references/example-request.json` is a complete, valid example; start from it.

- `reviewId`: a stable slug for this ask. Reuse it for every revision. `revision` starts at 1.
- `title` and `ask`: what the owner is deciding, in one line each. `requestedBy.agent` names you.
- `origin`: where the ask lives (`orca-item`, `linear-issue`, `github-pr` or `url`), with its label, title and URL, when you have them.
- `groups` and `items`: one item per decision, each in a group. An item has a short `title`, a `summary` of what is being decided and why it matters, and optionally a `proposal`.
- `actions`: two to five choices per item. Each has an `id`, a `kind` (`accept`, `reject`, `later` or `custom`), a short `label` and an `outcome` that says what you will do if it is chosen. Make every outcome something you will really do.
- `recommended` and `recommendationReason`: always recommend one action and say why. The owner can accept the recommendations of open items with one click, so recommend only what you would do yourself. That click skips stale items and items whose recommended action is in `comment.requiredFor`; the owner decides those one by one, so list an action in `requiredFor` only when its comment is really needed.
- `comment.requiredFor`: the action ids that need a comment from the owner (for example a custom action that needs details). Use `[]` when none do.
- `basis`: what the item was true against, so the owner can see when it goes stale: `{"kind":"git","repo","ref","commit"}` for code, `{"kind":"linear","issue","updatedAt"}` for an issue. Use `[]` when nothing applies. It is recorded context, not a live check: before acting on a decision that depends on it, verify that it still holds.
- Evidence and visuals, only when they help the decision:
  - `evidence` of type `code` (path, commit, line range and excerpt of at most 400 lines), `diff`, `link`, `diagram` or `issues`. Prefer a short excerpt around the lines that matter over a whole file.
  - `visuals` (a dependency `graph` or a `timeline`) together with `releases`, only when the decisions are about order or dependencies.
  - `related` and `context` links for background reading.

A request is at most 2 MB and 200 items. If the ask is bigger, split it into several reviews.

## 2. Publish and post the link

1. Call `publish_review` with the request. After the first publish only, and before you post the link, call `wait_for_decisions` once without a cursor, keep its `cursor` and handle the decisions it returns like any later return (step 3 below), so a refresh request or decision made right after the owner gets the link is not lost. After a later revision keep using the cursor you already have, and when you resume in a new session reuse the last cursor you processed. If publishing fails:
   - `invalid_request` returns an `issues` list of JSON paths and rules. Fix each and publish again.
   - `asset_missing` returns a `paths` list of screenshot JSON paths whose `sha256:` refs are not in the local library. Add those images with `add_assets` and publish again.
   - `revision_not_newer` means the review already has that revision or a newer one. Read the current revision with `get_decisions`, then find a confirmed copy of the request for that revision. `get_decisions` omits the request, so a copy is confirmed only when it is the exact request published for that revision, from your own publish or an authorized read of the store (the publish result carries identifiers and the `snapshot`, never the request, so it supplies the snapshot to compare), and the `snapshot` it was published with equals the `snapshot` in `get_decisions`. A draft whose publish was rejected is not confirmed. Apply your intended edits to that copy, preserving newer content outside those edits, and publish with the current stored revision plus one. If another publish wins, repeat the reconciliation. If you cannot verify the current request or resolve conflicting edits, pause and ask the owner how to proceed.
   - `review_submitted` means the owner already submitted. Wait for the owner to reopen the review before you publish again.
   - After `daemon_unavailable`, the revision may be stored while you lack its URL. Follow "Recover a lost publish response" below before you retry.
   - For any other error, follow its message.
2. The result has `url`, the local review page. Post it where the ask lives as a link titled **Review in Diffpanel**, with one line on what the owner is deciding:
   - **Orca item**: put the link in the item update with the harness's own Orca tools.
   - **Linear issue or PR**: post it as a comment with the tool you have for that place. Follow any rule that says to ask the owner before posting to a workspace.
   - **Chat**: write it in your next message.
3. Tell the owner that the page is on their machine and opens there.

## Recover a lost publish response

The daemon can store a publish while its response is lost. `get_decisions` returns neither the URL nor the request, so the link comes from `list_reviews` and stays unconfirmed until the owner matches it to your intended request.

1. Call `get_decisions`. `review_not_found`, or a revision below the one you sent, means nothing was stored: publish the same request again, unchanged. If that fails with `revision_not_newer`, the first publish landed meanwhile: start again at this step. A revision equal to or above yours may be your publish or someone else's: note its `revision` and `snapshot` and continue.
2. Call `list_reviews` and take the row whose `reviewId` and `revision` match. Its `url` is the review page. With no matching row, pause and ask the owner.
3. For a first publish, call `wait_for_decisions` once without a cursor and keep its `cursor`; for a later revision keep the cursor you already hold, or do as for a first publish if you hold none. Act on nothing it returns until step 5.
4. Share the link as unconfirmed, only through a channel the owner authorized for this review (for example a private chat with them), together with the complete request you meant to publish. Ask the owner to open the page, compare it with that request in the JSON drawer's Request tab, and read the revision (page header) and `snapshot` (Decisions tab) from the page, not from your message. Keep the request content inside such private surfaces; where the ask lives, say only that the review awaits confirmation.
5. The review is confirmed only when the owner says the request matches and gives the revision and snapshot they read, and a fresh `get_decisions` returns that same pair, all equal to the pair you noted in step 1. If any pair differs, or the owner says the request does not match or does not confirm, hold every decision and refresh, tell the owner, and reconcile through `revision_not_newer` above, using only a confirmed copy. On later reads, a different `revision` or `snapshot` also puts the review back on hold.
6. After confirmation, post the link where the ask lives as in section 2, items 2-3, replacing the awaiting-confirmation note; use a neutral status line unless the request details are authorized for that place. Then handle the decisions a fresh `get_decisions` returns as section 3 describes, including a `submitted` review, since the owner may have acted before your cursor. Continue from the kept cursor, which delivers `refresh_requested` events that arrived on hold, together with later events. Only when step 3 of this list captured an initial cursor (a first publish), ask the owner to restate in the private channel any item they asked to refresh before then (the page lets them request it only once), and handle those items as refresh requests; do the same if step 3 captured one for a later revision because you held none. A cursor you already held for a later revision replays every request after it, so do not ask for those again, and still handle any refresh request from an earlier return that is still pending.

## 3. Wait and act

Call `wait_for_decisions` with the `reviewId` and the cursor you kept in step 2. Without a cursor it returns at once with the current decisions and a `cursor`. Pass each returned `cursor` into the next call. A `timeout` outcome means no event reached you: call again with the same cursor.

Every return carries all current decisions, not only new ones, and a `progress` list with each item's reported status. On an `events` outcome, act on the decisions you got, even if the review is not complete.

When you resume in a new session, read the current state with `get_decisions` and act on nothing yet. Then call `wait_for_decisions` with the last cursor you processed and a short `timeoutSeconds`, and call it again with each returned cursor until a call times out with the same `revision`, `state` and decisions (including each `decidedAt`) as your read before it, whether that was `get_decisions` or the previous wait. Only then is the replay complete, so every `changed` and `cleared` event from while you were away replays before you act on any decision you read fresh. If a call times out and anything differs, call again with the same cursor: the snapshot is taken after the call stops listening, so it can already show a change whose event you have not received. Once the replay is complete, handle those events as described next, then continue with the remaining items. Without a saved cursor, compare what you last acted on with the fresh decisions, and treat an item that now differs as `changed` and one that is gone as `cleared`. In a new session, treat every decided item whose progress is not `applied` as possibly acted on already: neither `get_decisions` nor a later revision's carry-over shows whether an earlier session ran the action.

Also recover the holds an earlier session left, before you act on any item or check whether the ask can be resolved (section 4). Read where the ask lives and hold again every item reported there as held, for a correction or for unverified work, with no later note there that the hold ended. The review itself may not show such a hold: a cleared item has no decision and no progress, and a saved cursor past its `cleared` event does not replay it. If you cannot read those reports, ask the owner which items are held and do not resolve the ask until they answer. So that a later session can find every hold, name the item where the ask lives when you hold it, before you save a cursor past the event that led to it, and post there when the hold ends.

First handle items with `changed` or `cleared` events, which can arrive after `mark_applied` succeeded. Use the same recovery if a fresh read shows a decision you already acted on now differs, even when no event came with it, or if `mark_working` or `mark_applied` fails with `decision_changed`. Read the latest decision with `get_decisions`. If it already shows the item as `applied`, skip the item. Otherwise check what work already happened. If you cannot verify what it did, report that where the ask lives and hold the item as unverified (item 2 of the list below), even when the decision is now cleared and nothing is left to apply. If the decision is now cleared, stop acting on it and report any side effect from work already done. If there is a current decision and no prior work to reconcile, handle it in the steps below. Otherwise, reconcile prior work with the current decision only where you are authorized. Call `mark_working` successfully before making a corrective change, and reread the decision if it changed again. Report any side effect you cannot reconcile, and do not run the item's new action until the owner resolves it. The owner releases the hold by changing the decision again (a `changed` event, or a `decided` event after a `cleared` one; a submitted review must be reopened first) or by an answer where the ask lives that tells you how to reconcile. Your own `reply` is never an answer, and the owner cannot post one. While an item is held, check where the ask lives between `wait_for_decisions` calls. On release, read the decision again and follow this paragraph from the start. If the answer would need a different outcome than the decision records, ask the owner to change the decision and keep holding. If the result already satisfies the current decision or reconciliation completes it, call `mark_applied` without repeating the action. Leave undecided items untouched.

For each remaining decided item whose `progress` status is not `applied`:

1. Call `get_decisions` and take the item's action, outcome and comment from that fresh read, not from the wait result. Skip the item if the fresh read shows no decision for it.
2. If the progress is `working` and you did not set it in this session, an earlier session stopped before `mark_applied`. Progress is also empty after a new revision or after the owner changed the decision. In a new session, and in both of those cases, unless your own record shows you never acted on the item, check where the effects of the item's actions live, not only the current one's, since the owner may have changed the decision. Rule out or reconcile the effects of every other action first, both before you finish partial work and before you record the current action as applied. Take the first of these that applies:
   - If you cannot verify the result, or cannot rule out the effects of another action, report the uncertainty where the ask lives, hold the item as unverified and go on to the next item without acting.
   - If the effects of an earlier action are present, handle the item as a `changed` one: reconcile them before anything else.
   - If the current action already succeeded, call `mark_applied` without repeating it, and go on to the next item.
   - If only part of it is done, call `mark_working`, do only what remains, call `mark_applied`, and go on to the next item.
   - If you can verify that no action has run, continue with step 3. A check that finds no trace but cannot rule one out counts as unverified.

   Recheck an item held as unverified when the owner changes or clears the decision, when they answer where the ask lives with what the earlier work did, or when you find new evidence: read the decision again and repeat this check, using the answer as evidence. A changed or cleared decision alone does not verify the earlier work. The hold is released only when you can verify what that work did; for a cleared item, also report any side effects before you end the hold.
3. Otherwise call `mark_working` with a short note, and do what that action's `outcome` says.
4. Call `mark_applied` when it is done.

Never redo an item whose progress is `applied`. A new revision starts with empty progress, so for a carried-over item you already applied, call `mark_applied` again without repeating the work.

A `refresh_requested` event means the owner wants an item (or, when its `itemId` is null, every item) checked again. Re-check its evidence and `basis`, then publish a higher `revision` with the updated content, or say that nothing changed: `reply` in the item's thread, or, for a review-wide refresh (no `itemId`, so no thread), post a short note where the ask lives. The returned cursor is already past the event, so it will not come back.

Answer an owner's question in an item's thread with `reply`. To change a request (new evidence, a corrected recommendation), publish it again as a higher `revision` of the same `reviewId`. Decisions on items that did not change carry over; the result's `clearedItemIds` lists decided items the new revision reset, which you must read again.

Use `list_reviews` to find a review whose `reviewId` you no longer have. Archived reviews are left out unless you pass `includeArchived: true`; `get_decisions` still reads them.

## 4. Summary and resolve

The review is done when `wait_for_decisions` reports it submitted (`state` is `submitted` in the decisions). Finish applying every decided item that is not yet `applied`, except an item held for a correction you could not reconcile or for earlier work you could not verify (step 3): leave that item alone and report it where the ask lives. Then read the review once more with `get_decisions`, and replay from your cursor until the replay is complete (section 3), because an item cleared or changed just before Submit may not have reached you as an event yet. Handle any `changed` or `cleared` event first, then repeat this check. Only if the review is still `submitted` and every current decision is handled, post one line where the ask lives, using the `summary` from the decisions, for example:

```
Review submitted: 3 of 3 decided: 2 accept, 1 split.
```

Add what you did about the items that matter (for example the custom action and the owner's comment on it). Do not resolve the ask while an item is held for an unreconciled correction or for unverified work. Keep checking where the ask lives for the owner's release, as step 3 describes. When every held item is released and handled, read `get_decisions` again and, if the review is still `submitted`, every current decision is handled and no item is held, post the summary. Check those conditions only once the replay after that read is complete, as in the final check above: handle any `changed` or `cleared` event it delivers first, then start again from the read. Resolve the ask in that place (close the Orca item as answered, mark the Linear issue or PR conversation resolved, or say in chat that you are done). If the owner reopens the review, go back to step 3.

## Rules

- Do not write secrets into a review, a reply or a progress note.
- Do not act on an undecided item, and do not treat a recommendation as a decision.
- Diffpanel does not post anywhere. Posting the link, the summary and resolving the ask is always your job.
