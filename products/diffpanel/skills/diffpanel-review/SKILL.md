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

1. Call `publish_review` with the request. After the first publish only, and before you post the link, call `wait_for_decisions` once without a cursor, keep its `cursor` and handle the decisions it returns like any later return (step 3 below), so a refresh request or decision made right after the owner gets the link is not lost. After a later revision keep using the cursor you already have, and when you resume in a new session reuse the last cursor you processed. A request that fails validation returns `invalid_request` with an `issues` list of JSON paths and rules: fix each and publish again. Other errors need their own recovery: on `revision_not_newer`, read the stored revision with `get_decisions`, set a higher `revision` and publish again; on `review_submitted` (the owner already submitted), wait for the owner to reopen the review before you publish again; after `daemon_unavailable`, check with `get_decisions` whether the revision was stored before you retry. For any other error, follow its message.
2. The result has `url`, the local review page. Post it where the ask lives as a link titled **Review in Diffpanel**, with one line on what the owner is deciding:
   - **Orca item**: put the link in the item update with the harness's own Orca tools.
   - **Linear issue or PR**: post it as a comment with the tool you have for that place. Follow any rule that says to ask the owner before posting to a workspace.
   - **Chat**: write it in your next message.
3. Tell the owner that the page is on their machine and opens there.

## 3. Wait and act

Call `wait_for_decisions` with the `reviewId` and the cursor you kept in step 2. Without a cursor it returns at once with the current decisions and a `cursor`. Pass each returned `cursor` into the next call. A `timeout` outcome means nothing happened: call again with the same cursor.

Every return carries all current decisions, not only new ones, and a `progress` list with each item's reported status. On an `events` outcome, act on the decisions you got, even if the review is not complete. Handle each decided item whose `progress` status is not `applied`:

1. Call `get_decisions` and take the item's action, outcome and comment from that fresh read, not from the wait result. Skip the item if the fresh read shows no decision for it.
2. Call `mark_working` with a short note, and do what that action's `outcome` says.
3. Call `mark_applied` when it is done.

Never redo an item whose progress is `applied`. A new revision starts with empty progress, so for a carried-over item you already applied, call `mark_applied` again without repeating the work.

If `mark_working` or `mark_applied` fails with `decision_changed`, the owner changed the decision: read it again with `get_decisions` and act on the new one. Do not carry out a decision the owner has since changed or cleared. If the conflict comes after you already did the work, check what actually happened, bring the result in line with the latest decision where you are authorized to, and otherwise report the side effect. Items the owner has not decided stay untouched.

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
