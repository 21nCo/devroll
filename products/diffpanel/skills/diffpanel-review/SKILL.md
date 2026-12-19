---
name: diffpanel-review
description: Run a decision review through Diffpanel. Publish a review of proposed decisions, post the "Review in Diffpanel" link where the ask lives (an Orca item, a Linear issue, a PR or a chat), act on the owner's decisions as they arrive, report progress, and after Submit post the one-line summary and resolve the ask. Use when you need the owner to choose between options, approve a plan, or triage findings before you act.
---

# Diffpanel Review

Ask the owner for decisions through a review on their own machine, then act on what they decide. Diffpanel never writes where the ask lives; you do, with the tools your harness gives you for that place.

Never put secrets in a review: no tokens, keys, passwords, connection strings or private credentials, in any field, excerpt or reply. Leave them out or describe where they live.

## Prerequisites

The Diffpanel MCP server must be connected (`diffpanel mcp`). Its tools are `publish_review`, `get_decisions`, `wait_for_decisions`, `list_reviews`, `mark_working`, `mark_applied` and `reply`. If they are missing, stop and ask the user to connect the Diffpanel MCP server. It starts `diffpanel serve` itself when no daemon answers.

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
   - `revision_not_newer` means the review already has that revision or a newer one. Read the current revision with `get_decisions`, then find a confirmed copy of the request for that revision. `get_decisions` omits the request. Apply your intended edits to that copy, preserving newer content outside those edits, and publish with the current stored revision plus one. If another publish wins, repeat the reconciliation. If you cannot verify the current request or resolve conflicting edits, pause and ask the owner how to proceed.
   - `review_submitted` means the owner already submitted. Wait for the owner to reopen the review before you publish again.
   - After `daemon_unavailable`, read the stored revision with `get_decisions` before retrying. If the review is missing or still at the revision you based the request on, retry the same request. If you still cannot reach the daemon, report that the publish outcome is unknown and pause before retrying. If the revision is newer, follow the `revision_not_newer` recovery above.
     - If the revision matches the one you sent, recover the review page `url` for that `reviewId` from `list_reviews`. With the `diffpanel` SDK, validate what you sent with `validateReviewRequest` and compare `hashReviewSnapshot` of the validated request with `decisions.snapshot`. With authorized read access to the local review API, you can compare the `request` at the `apiUrl` from `list_reviews` with what you sent. If the content differs, reconcile it as a revision conflict.
     - If you cannot confirm the request yourself, keep the stored revision and snapshot. On a first publish, take the initial cursor before sharing the link. Follow the posting rules in step 2 to share the recovered URL as unconfirmed and ask the owner to check that specific revision in the review's **JSON → Request** view. Ask about any refresh they requested before you shared the link and re-check it before acting on decisions. Wait for confirmation, then use the fresh `get_decisions` read before acting to check that the revision and snapshot still match what you asked the owner to confirm. If either changed or the owner found different content, follow the revision conflict recovery.
   - For any other error, follow its message.
2. Use the local review page `url` from the publish result or `list_reviews`. Post it where the ask lives as a link titled **Review in Diffpanel**, with one line on what the owner is deciding:
   - **Orca item**: put the link in the item update with the harness's own Orca tools.
   - **Linear issue or PR**: post it as a comment with the tool you have for that place. Follow any rule that says to ask the owner before posting to a workspace.
   - **Chat**: write it in your next message.
3. Tell the owner that the page is on their machine and opens there.

## 3. Wait and act

Call `wait_for_decisions` with the `reviewId` and the cursor you kept in step 2. Without a cursor it returns at once with the current decisions and a `cursor`. Pass each returned `cursor` into the next call. A `timeout` outcome means nothing happened: call again with the same cursor.

Every return carries all current decisions, not only new ones, and a `progress` list with each item's reported status. On an `events` outcome, act on the decisions you got, even if the review is not complete.

First handle items with `changed` or `cleared` events, which can arrive after `mark_applied` succeeded. Use the same recovery if `mark_working` or `mark_applied` fails with `decision_changed`. Read the latest decision with `get_decisions` and check what work already happened. If the decision is now cleared, stop acting on it and report any side effect from work already done. If there is a current decision and no prior work to reconcile, handle it in the steps below. Otherwise, reconcile prior work with the current decision only where you are authorized. Call `mark_working` successfully before making a corrective change, and reread the decision if it changed again. Report any side effect you cannot reconcile. If the result already satisfies the current decision or reconciliation completes it, call `mark_applied` without repeating the action. Leave undecided items untouched.

For each remaining decided item whose `progress` status is not `applied`:

1. Call `get_decisions` and take the item's action, outcome and comment from that fresh read, not from the wait result. Skip the item if the fresh read shows no decision for it.
2. If the fresh progress is `applied`, skip the item. If it is `working` from an earlier session, check what actually happened before retrying. If the current action already succeeded, call `mark_applied` without repeating it. If the work is incomplete, resume only what still needs doing. If you cannot verify the result, report the uncertainty and pause work on that item.
3. Call `mark_working` with a short note before doing the work, then call `mark_applied` when it is done.

Never redo an item whose progress is `applied`. A new revision starts with empty progress, so for a carried-over item you already applied, call `mark_applied` again without repeating the work.

A `refresh_requested` event means the owner wants an item (or, when its `itemId` is null, every item) checked again. Re-check its evidence and `basis`, then publish a higher `revision` with the updated content, or say that nothing changed: `reply` in the item's thread, or, for a review-wide refresh (no `itemId`, so no thread), post a short note where the ask lives. The returned cursor is already past the event, so it will not come back.

Answer an owner's question in an item's thread with `reply`. To change a request (new evidence, a corrected recommendation), publish it again as a higher `revision` of the same `reviewId`. Decisions on items that did not change carry over; the result's `clearedItemIds` lists decided items the new revision reset, which you must read again.

Use `list_reviews` to find a review whose `reviewId` you no longer have.

## 4. Summary and resolve

The review is done when `wait_for_decisions` reports it submitted (`state` is `submitted` in the decisions). Finish applying every decided item that is not yet `applied`, then read the review once more with `get_decisions`. Only if it is still `submitted` and every current decision is handled, post one line where the ask lives, using the `summary` from the decisions, for example:

```
Review submitted: 3 of 3 decided: 2 accept, 1 split.
```

Add what you did about the items that matter (for example the custom action and the owner's comment on it). Then resolve the ask in that place (close the Orca item as answered, mark the Linear issue or PR conversation resolved, or say in chat that you are done). If the owner reopens the review, go back to step 3.

## Rules

- Do not write secrets into a review, a reply or a progress note.
- Do not act on an undecided item, and do not treat a recommendation as a decision.
- Diffpanel does not post anywhere. Posting the link, the summary and resolving the ask is always your job.
