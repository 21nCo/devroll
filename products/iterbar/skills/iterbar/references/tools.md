# Iterbar MCP tools

`iterbar mcp` serves these tools over stdio. Each one calls the project's daemon (`iterbar dev`), the only writer of
`.iterbar/`. A successful result carries its data as structured content and as the same JSON in a text block.

## Errors

A failed call is an MCP tool error (`isError: true`) whose structured content is
`{ "error": { "code": "<code>", "message": "<text>" } }`; the text block reads `<code>: <message>`. A failed
`wait_for_feedback` that had got as far as a cursor also carries it, as `cursor` next to `error` (and as JSON on a
second line of the text block); continue with that cursor.

| Code | Meaning | What to do |
| --- | --- | --- |
| `daemon_unavailable` | No daemon serves the project: none was started, it stopped, or `.iterbar/daemon.json` is stale or for another project. | Ask the user to run `iterbar dev` in the project root, then retry. |
| `daemon_outdated` | The running daemon is older than this server and lacks what the call needs (`expectedStatus` on `set_status`, or `announce_update`). Nothing was sent. This also applies when the daemon lacks support for `list_unacknowledged_feedback` or `acknowledge_feedback`. | Ask the user to update Iterbar in the project and restart the dev server, then retry. Never retry without `expectedStatus`. For `announce_update`, go on without announcing. |
| `not_found` | No feedback item (or attachment) has that id. | List again; the id came from somewhere else. |
| `invalid_request` | The input was refused, for example a `cursor` that no tool returned. | Fix the input. |
| `status_changed` | `set_status` was given `expectedStatus`, and the item's status is no longer that one: the user or another agent changed it since you read it. `acknowledge_feedback` fails with it too, when the original feedback is still pending and the thread's status is no longer the one you saw. | Read it again with `get_feedback` and handle it from what it says now; change no code for the change that failed. |
| `unsupported_schema_version` | The daemon speaks a newer protocol than this server. | Ask the user to update Iterbar. |
| `internal` | Anything unexpected. | Report the message to the user. |

Inputs that do not match a tool's schema (an unknown status, a timeout above 1,800 seconds) are refused by the MCP
server before any daemon call, as an `Input validation error` tool error.

## Feedback items

Every tool that returns feedback returns full items:

- `id`, `kind` (`comment` or `choose_variant`), `status` (`open`, `working`, `needs-info`, `done`, `resolved`,
  `archived`), `createdAt`, `updatedAt`. `resolved` is an older name for `done`; `archived` means the user put the
  thread away in the bar. A thread the user deletes in the bar is gone: `get_feedback` then fails with `not_found`;
- `barAgent: { since }`, only while the user has handed the thread to the agent that runs in the bar: no tool gives
  you events for such an item, and `set_status` `working` on it fails with `status_changed`;
- `text`: the comment, or the optional note of a variant choice; `choice: { slot, variant }` for `choose_variant`;
- `pageUrl` and `activeVariants` (`[{ slot, variant }]`, the variants shown when it was sent);
- `target`: `null`, or the element: `selector`, `textExcerpt`, `boundingBox` and `sourceLocation`
  (`{ path, line, column }`, project relative, or `null`);
- `screenshot` and `evidence` attachment references (or `null`), and `screenshotUnavailableReason`;
- `devState`, only on comments sent from a page with dev controls: `controls` (`[{ id, kind, state }]`), `actions`
  (the last 20 successful runs and time runs, in the order they started: `[{ id, input?, at, by: "owner" | "agent" }]`)
  and `clock` (`{ now, offset, frozen }`, when the page has a time control). Replay it with `run_control` on a freshly
  loaded page, never the user's (actions already ran there), as the skill's step 2 says; it holds control states and
  run inputs only, never handler code or page data;
- `replies`: `[{ id, author: { kind: "user" | "agent", name }, text, createdAt }]`, oldest first;
- `batchId`, `batchSize` and `batchIndex` (its place in the batch), only on items the user sent together from the bar's draft tray: the same id on every item
  of that batch, and how many items the batch holds once all are sent.

## `list_feedback`

Inputs, all optional: `status`, `kind`, `since` (ISO 8601; items updated at or after it), `batchId` (only the items of
that batch); `cursor` (your latest one,
from `list_feedback` or `wait_for_feedback`).

Result: `{ items, cursor }`, oldest first; with a `cursor` and no filters, also `events` (as in
`wait_for_feedback`): what is new since that cursor. Pass the returned `cursor` to `wait_for_feedback`. It counts as
seen only what you were shown:

- no filters, with a cursor: every listed item is shown, so the cursor moves past all of it;
- filters, with a cursor: your cursor comes back unchanged, so events on items the filters hid (a user's answer on a
  `needs-info` thread while you list `open` ones) are still returned by the next wait. So are the events of the items
  it did show. Use an unfiltered listing with your cursor to see what arrived, the unacknowledged list to find pending
  work, and a filtered listing only to look things up;
- without a cursor: the cursor starts now, and everything sent before the call counts as seen.

An unfiltered listing also returns `unacknowledged`, the number of pending event keys across all threads. Advancing
the cursor and recording delivery leave those keys pending. Filtered listings omit the count. It is `null` if the count
could not be read; the items, events and cursor are still complete, and `unacknowledgedUnavailable` explains what to do next.

A listing without a cursor counts everything sent before it as seen, so at the start of a session check every item it
returns, whatever its status, resolved and done ones included, using the replies each item carries. Call
`list_unacknowledged_feedback` at startup and after a poll reports pending keys or an unknown count (`null`). Its `pendingKeys` tell you which
events still need handling, including when the cursor returns an event again or an acknowledged thread is still
open. Use `list_feedback` to resume unfinished `working` items left by an interrupted session once you know no agent
is still working on them. Claiming acknowledges the original feedback, so these items may be absent from the pending
list. A pending original comment on a thread marked archived, done or resolved needs no code or status change. Clear
its key with `acknowledge_feedback` after handling any pending user replies you read. Handle other pending new feedback.
An open thread whose original-feedback key is pending again was reopened by the user and needs handling, also when you
handled that event before.
An acknowledgement never settles a winner pick: `get_slot_picks` decides what the pick still needs, also when the pending
list omits it.
Among pending replies, answer any user reply that no later agent reply answers, judged by what the replies say, not
by who wrote last (a user can reply after you read a thread and before you reply, so their reply comes first and is still
unanswered; a user reply leaves the status as it was, so a resolved thread can hold one). Such a reply on a resolved or
done thread reopens it: `set_status` `working` and handle it like new feedback, except on a winner pick (a
`choose_variant` item, or a comment `get_slot_picks` lists as a pick), which a reply never reopens: answer it through
`get_slot_picks` and the skill's collapse steps. For that check, call `get_feedback` only
when you need an item's detail, with `includeAttachments: false` unless you need its screenshot or evidence. Right
before you reply and set a thread done or needs-info, read it again with `get_feedback` so your reply covers every user
reply in it. Before you stop, call `list_feedback` without filters and with your latest cursor once more, then check
the pending list.

## `list_unacknowledged_feedback`

No inputs. Returns `{ items }` with every thread that has at least one pending event, oldest first. An item includes
`pendingKeys` in thread order: `feedback:<id>` for the original feedback and `reply:<id>` for user replies. It
includes events that were delivered and still need acknowledgement, including new replies on done threads. Delivery
marks and the cursor stay unchanged.

On older feedback without delivery state, open, working and needs-info threads count as pending, and done,
resolved and archived threads count as acknowledged. Before you stop, `list_unacknowledged_feedback` must return an
empty `items` list. Read and handle any pending events it returns, even if your cursor is past them, then check again.

## `acknowledge_feedback`

Input: `feedbackId`. Use it after reading and handling a thread that needs no reply or status change. It
acknowledges the original feedback and the user replies this MCP connection showed you before the call. New and
unseen replies remain pending. The acknowledgement applies to all agents and keeps the first acknowledgement time
on retry. Status, replies and delivery marks stay as they were.

Result: `{ events }`, each with `feedbackId`, `key` and `delivery` including `acknowledgedAt`.

When the user reopens a finished thread, its original feedback is pending again. So pending original feedback is
acknowledged only while the thread has the status you last saw: otherwise the call fails with `status_changed`, and the
original feedback stays pending. Original feedback that is already acknowledged is confirmed again, whatever the status.
A thread you have not read on this connection fails with `invalid_request`.

Both acknowledgement tools require a daemon that supports reopening this way (`reopenPending` in its features). On any
other daemon the tools fail with `daemon_outdated` before making a request. If the tools are missing
from the MCP server, update Iterbar and restart the MCP server to make them available.

## `get_feedback`

Inputs: `feedbackId`; `includeAttachments` (default `true`).

Result: `{ feedback, attachments }`, where each attachment is `{ id, kind, mediaType, byteLength, path, inlined }`.
With `includeAttachments`, the content also has the screenshot as an `image` block (PNG) and the evidence as a
`resource` block (JSON text, `file://` URI of its file). Evidence larger than 1 MiB is not inlined; read the file at
its `path` instead. Screenshots are always inlined when attachments are requested; they can be up to the store's
screenshot limit, so pass `includeAttachments: false` and read the `path` when you do not need the image.

The evidence JSON is `{ schemaVersion: 1, window: { start, end }, omittedEvents, events }`: catchfn evidence events v1
(`kind` `console`, `error`, `network` or `websocket`, each with a `timestamp` in epoch milliseconds), oldest first,
from 30 s before the comment was sent (Send, or Send all for a draft) to 5 s after. Network events hold the method, URL, status, duration and headers,
with sensitive values as `[REDACTED]`, and never a body. Console and error events are masked whole: a console event
keeps its `level` and exactly one `"[Masked]"` per argument; an error event keeps its `source` (`error` or
`unhandledrejection`), `lineno` and `colno`, with its `message`, `name`, `value` and `filename` as `"[Masked]"` and its
`stack` reduced to one `[Masked]:<line>:<column>` per frame (or `"[Masked]"`). A Chromium (V8) stack is always
`"[Masked]"`, for uncaught errors and rejections alike; there, `lineno` and `colno` locate an uncaught error. A Firefox or
Safari (`<function>@<source>:<line>:<column>`) stack keeps the location of each line the bar recognizes as a frame (at most 50),
for both sources, as `[Masked]:<line>:<column>`; a frame whose source is a URL is no exception (it keeps its location, never
the URL), and every line not recognized as a frame is left out. When the bar cannot recognize the engine's own stack style (an empty or unknown probe stack,
or a `prepareStackTrace` formatter installed), every stack is `"[Masked]"`. The numbers are the browser's own unless the page wrote frame-shaped text into a stack or
dispatched the error event itself. Recording an error reads none of the thrown or rejected value (no getter, conversion,
proxy trap or diagnostic accessor of it or its prototype chain runs): an error gets a masked `name` and `stack`, any other
value a masked `value`. A DOMException's inherited stack is never read (its stack is `"[Masked]"` unless it has its own).
That holds only if the page did not replace the built-ins the bar uses for it: those taken when the bar loads
(`Error.isError`, `DOMException.prototype.code`, the `Error.prototype.stack` getter a thrown error's stack is read with,
the `ErrorEvent` and `PromiseRejectionEvent` getters, `addEventListener`, `removeEventListener`, `Date.now`) before
then, and every other built-in, looked up when used, at all: among them the global `Error` and its `stack`, which the
bar's stack-style probe reads the first time evidence is masked or an error recorded (possibly before any error), and
`Reflect`, `Object`, `Array` and `Math`. A replacement runs in the built-in's place.
They tell you when and where something
was logged or thrown, never what it said. `omittedEvents` counts the window's oldest events left out to
bound the file's size, and any console call with more arguments than the file could hold placeholders for, which is
left out whole rather than shortened.

## `get_batch`

Inputs: `batchId` (any item's `batchId`); `includeAttachments` (default `true`).

Result: `{ batchId, count, expectedCount, complete, lastArrivedAt, items }`, where each entry of `items` is
`{ feedback, attachments }` as `get_feedback` returns them, plus `supersededBy` (the newest copy's id) on an earlier copy
of a comment the user sent again after a lost answer, perhaps edited: act on the copy it names only if that copy
also needs action (see the selection below), reply on this one that it was sent again and set it `resolved`. Judge the newest copy against the code as it is now: if the code already
does what it asks, reply that it is done and set it `done`; otherwise make the change. Attachments are inlined up to
24 MiB per call; past that an attachment has `inlined: false` and is read from its `path`. Entries come in the order the user put them in the tray (by `batchIndex`; a retried comment keeps its place), then any
without an index in arrival order. If `wait_for_feedback` returns events for other threads while you wait for the rest of
a batch, keep them and handle them after the batch, then go on with the cursor it returned. With `includeAttachments`, the content also has each item's screenshot
as an `image` block and its evidence as a `resource` block, each group after a text block `Attachments of <id>:`.
The bar posts a batch one item at a time. `expectedCount` is how many items the batch holds (the newest item's
`batchSize`, since a comment the user withdrew after a failed send lowers it), and `complete` says whether all of them
have arrived (`null` when no item gives a size; a comment stored twice counts once, by its `batchIndex`). When
`complete` is `false` and `lastArrivedAt` (the newest item's `createdAt`) is under a minute ago, call
`wait_for_feedback` with a `timeoutSeconds` no longer than what is left of that minute, then `get_batch` again.
Otherwise the rest will not come (the user may have dropped a comment that failed to send, or deleted one from the
inbox, which `expectedCount` does not account for): work on the items present.
Read the whole batch for context. Use `list_unacknowledged_feedback` to work only on actionable items whose original
feedback is pending, plus the unfinished `working` items you are resuming, taken from this result: claiming
acknowledged them, so the unacknowledged list may omit them. Leave acknowledged `open` items alone. Handle
later user replies individually. Fails with `not_found` when no item has that `batchId`. It is a lookup like a filtered
`list_feedback`: it never moves your cursor.

## `reply`

Inputs: `feedbackId`, `text` (plain text, not blank, at most 20,000 characters).

Result: `{ feedback }` with the new reply last. The reply's author is `{ kind: "agent", name }`, named after your MCP
client.

## `set_status`

Inputs: `feedbackId`, `status`: `working`, `needs-info` or `done` (`resolved`, an older name for `done`, is still
accepted). Agents never set `open` or `archived`; those are the user's, from the bar. `expectedStatus` (optional): the
status you last read; the change is made only while the item still has it, checked in the same write.

Result: `{ feedback }`. Setting the current status again changes nothing. With `expectedStatus`, an item whose status
changed since you read it fails with `status_changed` and is left as it is.

## `announce_update`

Announces to the project's daemon that an update to the preview is coming. Call it before a change that interrupts the
running preview, instead of posting a `reply` about it. Connected bars, and bars that connect later, show
"Update coming:" and the note until it is cleared, it expires or the page loads again. The user may not be looking at the
page, so do not count on the user having seen one.

Inputs: `note` (plain text, not blank, at most 200 characters; shown as text, never as HTML); `etaSeconds` (optional
integer, 1 to 600): how long the update should take; `clear` (optional): `true`, sent without the other two, removes the
current announcement; `false` is the same as leaving it out. `note` is required unless `clear` is `true`; other
combinations fail with `invalid_request`.

Result: `{ announcement }`: `{ note, etaSeconds?, announcedAt, expiresAt }`, or `null` once cleared. Clearing when there
is none is not an error. When another agent has replaced the announcement you made, `clear: true` leaves theirs in place
and returns it. An MCP server that has made no announcement since it started clears whichever one is current.

There is one announcement at a time per daemon, and a new one replaces it. It expires 30 seconds after `etaSeconds` has
passed, or after 60 seconds without `etaSeconds`. Announcements are not feedback: they are kept in the daemon's memory
only, create no thread and never end a `wait_for_feedback`. A daemon older than this server fails the call with
`daemon_outdated` and keeps whatever it had.

## `get_slot_picks`

Reads one slot's winner picks as one ordered history and says what to do next. Read-only.

Inputs:

- `slot`: the slot name (`choice.slot`).
- `pageUrls`: the slot's page URL, and any other URL you found renders the same `Variants` element (1 to 20).
- `commentPicks` (optional): comments you read as picking exactly one variant of this slot, as
  `{ feedbackId, variant, replyId? }`; `replyId` names the user reply that made the comment a pick, when its own text
  did not, and the pick is ordered by that reply. Pass them on every call for the slot.
- `readComments` (optional): ids of comments on those pages you read and found are not picks for this slot. Pass
  them on every call for the slot.

The agent's replies on a pick record what it did, by a first line that names the pick's variant and slot:
``Rendering variant `<variant>` of slot `<slot>`.`` before a render edit (with a `Before:` line naming what rendered
and the replaced code quoted exactly, with its file and line),
``Applied variant `<variant>` of slot `<slot>`.`` once it is recorded `done`, ``Not applying variant …`` when it closes
the pick without applying it, ``Asking about variant …`` when it sets the pick `needs-info`, and ``Put back the render
before variant …`` when it puts back its render edit; `Clean up the other variants?` asks before deleting the
discarded code, and `Cleaned up.` follows the clean-up, which happens only on the user's yes. For a comment a later user
reply made a pick, these lines end `` from reply `<replyId>`.`` instead of `.`, and the pick is ordered by that reply.
A comment with any of these lines for the slot counts as a pick even when it is not in `commentPicks`. A reply that
answers user replies has the line ``Read up to reply `<replyId>`.``: a user reply that line does not cover (by naming
it or a later one) is unread, whoever wrote last, and an `Applied` line after an unread user reply does not count.

Result:

- `events`: every pick, oldest first (by when it was made, then id), each with `feedbackId`, `source`
  (`choose_variant` or `comment`), `variant`, `pageUrl`, `status`, `createdAt`, `state`, `marker` (the agent's newest
  record: `rendering`, `applied`, `not-applying`, `asking`, `put-back`, `cleaned-up` or `null`) and
  `userReplyPending` (a user reply no `Read up to reply` line covers). `state` is `eligible` (open or working), `waiting` (needs-info), `applied` (done, resolved or
  archived, with a counted `Applied` line as the agent's newest decision), `closed` (done or resolved without being applied:
  declined, decided by a later pick, or marked done by the user), `withdrawn` (archived before it was applied) or
  `replaced` (an earlier copy in the same batch place, with `replacedBy`).
- `applied`: the variant of the newest applied pick, which the slot should render, or `null`; `appliedBy`: that
  pick's id, or `null`; `cleanup`: where its clean-up stands: `ask` (post the question), `await` (no answer yet), `answered` (read the
  user's reply after the question; delete only on an explicit yes) or `null`; `cleanupReply`: when `answered`, the
  newest user reply after the question, which must still be that yes before each deletion.
- `next`: the newest eligible or waiting pick after the newest applied one, or `null`.
- `fallback`: older picks that stay eligible behind `next`, oldest first.
- `superseded`: picks to close as `resolved` without applying them.
- `unrecorded`: picks, newest first, whose newest `Rendering` line has no counted `Applied` line and no `Put back`
  line after it, whatever their status.
- `unread`: comments on the pages to read first: open or working ones in neither `commentPicks` nor `readComments`,
  and ones of any status (not picks, and not recorded for another slot) whose newest reply is the user's, read before
  or not.
- `action`: `read` (read the `unread` comments first), `apply`, `review` (read `next`'s user reply first), `clarify`
  (change no code), `close` (only `superseded` is left) or `none`.

The same items always give the same answer, however often an event is delivered.

## `list_slots`

No inputs. Result: `{ pages }`, one entry per page URL that reported its slots, most recently reported last:
`{ pageUrl, reportedAt, slots: [{ slot, variants, defaultVariant, activeVariant, mounts }] }`. Variant descriptions stay
on the page (the bar shows them); the source has them. Pages report while
they are open in a browser with the bar; the list is kept in the daemon's memory and starts empty when it restarts.

## `wait_for_feedback`

Inputs: `cursor` (optional, from the previous `list_feedback` or `wait_for_feedback`); `timeoutSeconds` (integer,
default 300, 0 to 1,800).

Blocks until something new arrives after the cursor, or the timeout passes. New means a feedback item was created or
a user replied in a thread. Agent replies and status changes are not new. Without a cursor, the wait first takes a
baseline: it lists the feedback and counts everything in that listing as seen, then lists once more, which returns at
once anything sent after the first listing; anything that lands later is new too, even if it arrives before the wait
is listening for events. Once the second listing has finished, every outcome (and a failure) carries a cursor that
resumes from the baseline. If the timeout or a failure (the daemon stopped between the two) ends the wait before the
second listing has finished, nothing was handed to you and there is no cursor: call `list_feedback` without filters
(once `iterbar dev` runs again, after a failure), which shows every item, and continue with its cursor.

A cursor relies only on the order in which the daemon commits feedback, never on how long a write or a listing takes:
an item that takes long to save is still returned once it is saved. Every cursor a tool returns is accepted by the next
call, however much feedback arrived: after a large burst, the tool lists a few more times to keep the cursor small
(whatever those listings find is returned too).

Events are delivered at least once, by `list_feedback` and `wait_for_feedback` alike. When those extra listings still
leave too much (feedback committed faster than the daemon lists it), or a wait's timeout cuts them short, the cursor
keeps its position but forgets which recent events it returned, so some of them can be handed over again; none is
skipped. A `created` event is identified by its `feedbackId` and a `user_reply` event by its `replyId`: remember the
ones you have handled (a user reply you read and answered counts) and skip an event you already handled or that the
stored backlog shows is acknowledged. The exception is a thread the user reopened: an open thread whose
original-feedback key is pending again needs handling, also when you handled its `created` event before. Look for
pending events, including a user reply that arrived while you were working, even when your own reply now comes after it.

The event wait ends at its timeout however much else changes meanwhile: every event request it makes, including both
baseline listings and the extra listings after a burst, is cut short at the timeout. The returned cursor stays at the
last listing that finished, so nothing a cut-short listing would have found counts as seen: a later call returns it.
A `timeoutSeconds` of 0 checks once. The wait uses a full event listing for the project-wide count when one is
available. Otherwise it tries a separate count, with at least one second and at most the normal daemon request
timeout (30 seconds) from the remaining budget. If the count fails, the wait still returns its items, events and
cursor. Continue with that cursor and call `list_unacknowledged_feedback` to check for pending work.

Result: `{ outcome, items, events, cursor, unacknowledged }`:

- `outcome`: `feedback` or `timeout`;
- `items`: the items with something new, oldest first (empty on timeout);
- `events`: `[{ feedbackId, kind: "created" | "user_reply", at, replyId? }]`;
- `unacknowledged`: the number of pending event keys across all threads, including on timeout, or `null` if
  the count could not be read. In that case `unacknowledgedUnavailable` explains what to do next;
- `cursor`: pass it to the next wait. It is missing only when a wait without a cursor timed out or failed before its
  baseline listings finished, so nothing was handed to you. Then call `list_feedback` without filters, which shows
  every item, including anything sent meanwhile, and continue with its cursor.

A client that sends a progress token receives a progress notification every 15 seconds until the response is ready,
so clients that reset their request timeout on progress keep waiting. If the daemon stops during the wait, the call
fails with `daemon_unavailable`. Once `iterbar dev` runs again, wait again with the `cursor` in the failure, or with
the one you passed when the failure has none; if neither exists, start with `list_feedback` without filters.
