# @iterbar/bar

The Iterbar dev bar: `<iterbar-bar>`, a framework-free custom element that
renders in its own shadow root. It is meant for development pages only; the
Vite plugin injects it with the daemon's address and token.

```ts
import { mountIterbarBar } from "@iterbar/bar";

// Defines <iterbar-bar> and adds one to document.body (or reuses the page's).
const bar = mountIterbarBar({ daemonUrl: "http://127.0.0.1:41234", token });
bar.addEventListener("iterbar-comment-mode", (event) => console.log(event.detail.active));
```

`defineIterbarBar()` only registers the element. You can then set the
`daemonUrl` and `token` properties, or the `daemon-url` and `token`
attributes. The bar never writes the token to an attribute.

## What it shows

The bar is a toolbar docked at the bottom of the page. Collapsed (the default)
it shows only the Iterbar logo. Clicking the logo, or **Ctrl/Cmd+.**,
expands it: next to the logo the icon-only tools (Comment, Settings, Help), a
divider, then the labelled tools (Inbox, with its open count and, dashed, its
draft count; Variants; Dev, when the page has dev controls), mirrored when the
toolbar runs right to left; clicking it again collapses it. Hovering and focus
never expand it; a panel, the composer or comment mode show the whole toolbar
while they last. The logo stays where it is when the toolbar expands, and
dragging it (or the arrow keys, Home and End on it) moves the toolbar along
the bottom edge. The place, the expanded state and the open panel are
remembered per project. The inbox and the draft tray share one full-height
sheet on the side of the screen the logo is on (moving across when the toolbar
is dragged past the middle), switched by Inbox | Drafts tabs at its top;
Dev, Settings and Help open in the same kind of sheet (stopping above the toolbar
when the toolbar is under it). Variants opens as a fixed-height popover above
the toolbar, as wide as the toolbar, which widens to fit it while it is open.
Counts are neutral (foreground on a muted fill), never the accent colour.

**Agent chat.** When the daemon can run a coding agent (Claude Code or Codex,
installed and signed in on this machine), the bar can talk to it. It is
optional: without one the bar works as before and the controls below say what
is missing.

- Every thread in the inbox has an **Ask agent** button after its actions.
  Pressed, the thread shows a chat in place of its reply list: your messages,
  the agent's answers, a line for what it is doing, a card when it asks before
  running something, Stop while it works and "Undo last turn" after. The agent
  gets the comment, its element, the thread's replies and the path of its
  screenshot with every message. While a turn runs the thread is In progress;
  when it ends the thread goes to Needs info with the agent's answer as a
  reply, and you mark it done as usual. Pressing the button again shows the
  replies; the chat is kept.
- The **Chat** button in the toolbar (the sparkle, after Comment) opens a
  sheet with a chat that belongs to no comment. "Earlier chats" lists the
  others, "New chat" starts one, and "Agents" lists the agent homes, with
  what each one still needs (install, sign-in, or registering Iterbar's tools
  for Codex).
- The button under the message box names the agent home in use and opens the
  choice of home, model and permission ("Can edit" or "Read-only"). "Manage
  agents…" there opens the Agents view. The choice is kept per thread.
- Enter sends and Shift+Enter starts a new line. The inbox's own keys are
  unchanged, and Ask agent comes after a thread's other buttons in Tab order.

The bar asks the daemon about agents only once the inbox or the Chat sheet is
opened, and opens the agent event stream (`/iteration/events`) only after
that answer arrives, so a daemon without the agent routes gets one round of
requests and nothing more. The chat elements come from `@devroll/iteration`
and take the bar's colours in both themes.

**Comment pins.** Each thread on the current page that is still open, in
progress or needing info shows a small comment pin on the top-right corner of
its element, found again by the selector the bar recorded when the comment was
picked (one pin per element, with a count when there are several). A pin
follows its element as the page scrolls, resizes or changes; it hides while the
element is gone, hidden or out of view, and goes once the thread is done or
archived. Clicking it opens the inbox at that thread. An element the recorded
selector no longer finds (the page changed shape, or it is in a closed shadow
root or a frame) gets no pin; its thread is still in the inbox. A thread made
on an element inside a slot shows its pin only while the slot shows the variant
it was made on. Each draft not sent yet gets its own pin, neutral with a dashed
outline, on the element it was picked on; clicking it opens the Drafts tab at
that draft.

**Settings** (the gear before Help): the daemon's status and process, with
Stop (after a confirmation) and, when the Iterbar Vite plugin serves the page,
Start and Restart; where the agent's MCP server runs; the installed Iterbar
versions, a Check for updates button (the dev server asks the npm registry only
then) and the commands that update them; the toolbar's position, colours
(system, light or dark), keyboard shortcuts, screenshots and pins; and Clear
drafts and Delete all Iterbar data, each after a confirmation that says what
it removes. Nothing runs until its button is pressed.

Keys typed into the bar's own fields (the composer, a draft being edited, the
slot list) stop at the bar, so the page's keyboard shortcuts never see them.
This covers shortcuts that listen in the bubbling phase, as most do. A page
shortcut that listens on `window` or `document` in the capture phase sees the
key before the bar can stop it; such a handler should skip text entry by
checking `event.composedPath()[0]` (the field inside the bar's shadow root)
rather than `event.target` (the bar itself).

- **Variants**: the slots on the current page, read through the `window.__ITERBAR__` page
  API that `@iterbar/variants` installs. When the bar loads before the
  registry, it waits until the registry appears. With one slot the bar shows
  its name; with more than one, a dropdown chooses which slot's variants to
  show, one row each. Choosing a variant calls `select()` (the page API and
  the protocol call a slot's variants its "variants"). Once the registry shows that
  variant, the bar writes `slot:variant` into the `iterbar` URL parameter with
  `history.replaceState`, keeping every other parameter and the fragment. The
  bar also reports the page's slots to the daemon (`POST /slots`) under the
  page URL without its fragment or `iterbar` parameter.
- **Dev**: the page's dev controls, read and run through
  `window.__ITERBAR__.controls`, which `@iterbar/controls` installs when the
  page registers its first control. The Dev button shows only while the page
  has controls, and appears or goes as they register and unregister. Its sheet
  lists the project's presets first, then a section per group in the order
  the controls config gives (other groups follow in the order they were
  registered). An action is a button, a select a dropdown, a toggle a switch,
  a value a read-only readout, and a time control the dev clock's state with
  its presets, a date-time to move to, Freeze (or Run on) and Reset. Labels
  show as the page wrote them, "(mock)" included. Each control shows the
  result or error of its last run under it, and the presets their outcome,
  naming the step a preset stopped at; outcomes are also announced to screen
  readers. A Dev sheet left open on a page without controls stays closed
  until that page registers some, and an open sheet stays open while a hot
  update registers its controls again. The config's `shortcut` (such as
  `Mod+Shift+D`; `Mod` is Cmd on macOS and Ctrl elsewhere) opens and closes
  the sheet while the page has controls; without one the sheet has no
  shortcut.
- **Agent runs**: once the page has controls and the bar is connected, the
  bar registers the page with the daemon (again after each reconnect or
  navigation, hash routes included, once any agent run in progress has
  answered) and answers the agents' `list_controls`, `run_control` and
  `get_control_state` requests the daemon relays, through the same
  `window.__ITERBAR__.controls`. A run of a control the page does not
  declare is answered `unknown_control`, and a request made before the page
  navigated or reconnected is refused, without calling any handler. A
  control whose latest run an agent made shows "Run by" and the agent's name
  under it, until it runs again, and the sheet's "Agent runs" section lists
  the 10 latest agent runs on this page with their outcome.
- **Comment mode**: the Comment button or the [configured shortcut](#layout-keyboard-and-styling)
  (**C** by default outside text fields) sets `commentMode` and dispatches
  the `iterbar-comment-mode` event (bubbling and composed).
- **Composer**: a comment being written survives a page reload in its tab,
  with its element and the evidence choice: it is kept in the tab's
  `sessionStorage`, per project, for up to 7 days. It comes back without its
  screenshot and dev-state snapshot. A duplicated tab starts
  with a copy of its own. When storage is unavailable or full, the comment
  stays in the composer but does not survive a reload. The same holds for a
  bar inside a frame. A comment
  whose send was cut short by a reload or failed on a daemon error stays in
  the composer as unsent, with **Retry**: it carries the same attempt id, so
  a daemon that already has the comment, and still remembers the send (its last 1,000, until it restarts), does
  not file it twice. Changing the
  comment makes it a new one.
- **Update ready, reload**: with the Iterbar Vite plugin (Vite 7), a full page
  reload the dev server asks for is held while the composer is open, the draft
  tray holds a draft or a comment is being sent, and the toolbar shows one
  **Update ready, reload** chip, also while it is collapsed. The chip stays
  until it is clicked, which reloads the page once; until then further full
  reloads are held too, also once the comment is finished. Holding is best effort: a reload that had already begun
  still happens. Hot updates that need no reload are not held.
- **Update coming**: when a coding agent announces a preview update with the
  `announce_update` MCP tool, the toolbar shows **Update coming:** and the
  agent's note, also while it is collapsed, and announces it to screen
  readers. A bar that connects later shows the current announcement too. The
  notice goes away when the agent clears it, when it expires, and when the page
  loads again in that tab. The note is shown as plain text.
- **Draft tray**: comments picked and written but kept in the browser until
  **Send all** posts them, in order, as one batch. Drafts survive a page
  reload: they are kept in `localStorage`, per project and page origin, and
  nothing is sent anywhere before you send them. A draft older than 7 days is
  not restored, and leaves storage the next time drafts are stored. When
  storage is unavailable or full, a draft stays in the tray but does not
  survive a reload. Tabs on the
  same project and origin share them: a draft sent, edited or removed in one
  tab is sent, edited or removed in the others. A restored
  draft goes without a screenshot or a dev-state snapshot, which belonged to
  the page it was picked in. If its element is not on the page, the draft says
  so, gets no pin, and can still be sent with the target it recorded.
  Each draft can be edited or removed first, and hovering one outlines its
  element. Every comment of a batch carries the same `batchId` and the
  batch's `batchSize`, which agents read with the MCP `get_batch` tool (it
  says whether the whole batch has arrived). A draft the daemon refuses stays
  in the tray with the reason, and Send all retries it in the same batch,
  with any drafts added since. The batch continues only where the daemon's
  store still holds a comment of it, checked again by the daemon as it
  writes: a daemon restarted on another port or with another token over the
  same store continues it, while a cleared or different store gets a new
  batch. A comment whose answer was lost but which the store holds leaves
  the tray instead of being sent twice, and every send of a draft carries the
  same attempt id, so the daemon files it once even when a resend overtakes a
  send that was still arriving. Editing a draft, or removing its evidence,
  starts a new attempt id, so the changed comment is filed as new. A Send all
  that ends a batch with only the store's copies (a withdrawn draft was never
  stored) records the batch's smaller size with the daemon. A draft added
  while a batch is being sent waits for the next Send all.
- **Inbox**: the feedback threads, newest first, with status (Sent, Seen,
  Working, Needs info, Done, Archived), the target and page, and replies, which
  arrive live. The delivery line shows when the comment was sent or first
  seen, the latest recipient when known, or that an agent acknowledged it.
  Older daemons without delivery support show Open and In progress. An agent's
  older `resolved` status shows as Done. Filter pills,
  each with its count, show all threads but archived ones, open ones (open or
  needing info), those in progress, those done, or archived ones. The panel
  keeps one height whatever the filter; the list scrolls inside it, 25 threads
  at a time with **Show 25 more** and an "N of M" count. Threads can be
  selected with their checkbox (Shift for a range), Ctrl/Cmd-click, or by
  dragging across rows, then marked done, reopened, archived or deleted
  together (`POST /feedback/:id/status`, `DELETE /feedback/:id`); each opened
  thread offers the same actions. An opened thread that needs info (the
  agent asked a question) also offers a reply box: **Reply** (or
  Ctrl/Cmd+Enter) posts the answer as the user
  (`POST /feedback/:id/replies`), which reaches the agent as a `user_reply`
  event; the thread keeps its status until the agent sets another. Blank
  answers are not sent. A refused answer stays in the box with the daemon's
  reason; a failure for a thread no longer opened or listed shows in the
  inbox's alert instead. When the outcome of a send is unknown the bar
  lists the threads again and says to check the thread before sending it
  again. A delete waits six seconds with an Undo
  before it is sent (at once if the page goes away). Escape clears a
  selection, then closes the panel. Long comments and replies wrap.
  The bar keeps the newest 500 threads; older ones are counted as not loaded.
  The bar lists
  them with `GET /feedback` each time the `/events` WebSocket opens, then
  applies `feedback.created`, `feedback.updated` and `feedback.deleted`
  events as they arrive.
  Each listing replaces the threads, except that a listed copy older than the
  one held never replaces it, and an item that an event delivered while the
  listing was in flight keeps the event's copy against an equal-time listed
  copy and stays when the listing omits it; a strictly newer listed copy
  wins. When the bar no longer holds the content of such a thread, it counts
  the thread without showing a row. If that thread belongs among the newest
  500 kept, the count reads "not shown; updating" and the bar lists again:
  twice at once, then with the reconnect backoff while the stream stays open,
  until a listing or an event carries the content, or newer threads push it
  out of view. A thread older than the kept ones is counted as not loaded and
  triggers no further listing. An event replaces an item
  unless it is older (`updatedAt`) than the one held.
  Events that are malformed or from another schema version are ignored.
  Switching to another daemon URL or token clears the threads.

## Comment mode

While comment mode is on, hovering outlines the page element under the
pointer, and clicking one (or pressing Enter or Space on a focused page
element, a text field included, where the key then types nothing) picks it
instead of reaching the page: the press, the click, the focus change, a
context menu and the key, with its repeats and release, are all swallowed,
including presses on the document root, which is never picked itself. That
key stops being swallowed once it is released, the window loses focus or is
hidden, or it is pressed again. Clicks and keys inside the bar are left
alone, except Escape, which leaves comment mode from the bar too. The pointer
is a crosshair over page controls in comment mode. Stronger important cursor
rules and cursor styles inside a shadow root can still take precedence. On
browsers without constructed stylesheets, a strict style policy can limit
the crosshair to areas that use the page root's cursor. The temporary rule
lasts until the last picking bar leaves comment mode or is removed.
Picking an element opens the composer in a small popover below it, or above
it when there is no room below. The composer names
the element readably, by its accessible name or a short excerpt of its text
and the source file and line when known (`On “Suggestions” · AskBox.svelte:45`),
with the full source location and the selector in its tooltip. Picking another element keeps the typed text, Cancel
drops the pick, and Escape leaves comment mode from anywhere, discarding a
draft not yet posted (see below for one already posted). While comment mode
is off the picker has no page listeners and its outline layer is hidden, so
the page gets every event apart from the bar's shortcuts (Ctrl/Cmd+., the
comment shortcut outside text fields, and Alt+Shift+I). A page
script's own `element.click()` is never taken for a pick. The picker listens
on `window` in the capture phase, so only capture listeners the page added
to `window` before it can still see picking input.

**Add draft** (or Ctrl/Cmd+Enter) moves the comment into the draft tray and
leaves comment mode on for the next pick; its screenshot carries on in the
background. **Send** (or Ctrl/Cmd+Shift+Enter) creates the `comment` at once,
on its own, with `POST /feedback`, and ends comment mode. The element is
described when it is picked:

- **Selector**: from a closed set, tried in order: `[data-testid="…"]` when
  that test id is unique, `#id` when unique, then a tag/class/`:nth-of-type`
  child path from the nearest element (the picked one included) whose
  `data-iterbar-src` stamp or `data-iterbar-slot` name is unique, or from
  `:root` when there is none. Every selector is checked to resolve back to
  the picked element alone. Elements inside a page's shadow roots and iframes
  cannot be picked yet.
- **Text excerpt**: the rendered text with whitespace collapsed, at most 200
  characters.
- **Bounding box**: the border box in CSS pixels from the top-left corner of
  the document.
- **Source location**: the nearest well-formed `data-iterbar-src`, or `null`.
- **Active variants**: the variant each slot on the page shows.
- **Screenshot**: a PNG of the element rendered in the page with
  `modern-screenshot` from the pick, at the device pixel ratio, scaled down
  to stay within 4 MP. Every element is drawn alone at the image origin,
  upright at its exact (fractional) border box, scrollbars included, times
  its zoom; a non-replaced inline element at its box on screen. Its own
  transform, margins and offsets and its ancestors' transforms are left out,
  while transforms inside it are kept. An `<svg>` drawing is drawn from a
  copy of its markup, with the definitions it uses by `#id` from elsewhere
  on the page. Its root carries what the drawing inherits from the page.
  The copy is first checked in a hidden, sandboxed frame inside the bar
  that has none of the page's style sheets: each copied element must
  compute every style property (custom properties too) as its original
  does. What the page's rules give an element (a fill, opacity,
  transform, `d`, box-sizing or custom property) is given to its copy as
  computed (an empty custom property stays empty), and then every
  element is compared again, unless the copy has no style sheet of its
  own and has not changed since the element matched in every property.
  What a `<use>` shows is drawn with only its
  own attributes and inline style, the drawing's own rules and what it
  inherits from the `<use>`, which comparing elements cannot check for each
  `<use>`; so the screenshot is unavailable when the page could style it
  otherwise: a page style sheet it cannot read (another origin's), any
  page rule matching a shown element at any nesting or under any
  condition (a universal reset such as Tailwind's matches every element),
  one of the drawing's own rules that is nested, conditional or matches
  the copy differently, or a custom property the page registers
  (`@property` or `CSS.registerProperty`) that shown content uses. Rules
  are matched widened: `&` as its parent's selector, `:scope` and a
  namespace prefix as anything, and a `:not()`, `:nth-child(… of …)` or
  other non-monotone pseudo-class holding one (or under a default
  namespace) as anything. A drawing with text is unavailable (an image
  cannot be shown to use the page's font or rasterise it alike), as are a
  `#id` link the URL parser changes (a `%` escape, a tab or newline inside
  it), an attribute, own style sheet or value given to the copy with a
  character the image's markup drops (a control character, a lone
  surrogate, U+FFFE, U+FFFF), an SVG
  animation element in the drawing or one elsewhere targeting it, and
  `<use>` content a CSS animation moves. Otherwise transitions and
  animations are drawn as they are at that moment. Pointing, selection and
  list-marker properties (`cursor`, `pointer-events`, `user-select`,
  `-webkit-user-select`, `list-style-image`) are left out of the copy, as is
  a custom property that refers to an image. The size and scale are measured
  once its images and fonts have loaded, so an element that grows meanwhile
  stays within the cap, and the image produced is checked again: one over
  4 MP is not sent. One capture at a time reads, copies, checks and draws
  the element; a capture waiting for its turn holds no copy. A capture
  withdrawn by another pick, Cancel, Escape, the bar's removal or its time
  limit while it copies or checks the element stops at the next node it
  copies or checks, or its next step, removes its frame and lets the next
  capture start at once. One withdrawn while it is
  drawn and encoded (which waits on nothing outside the page) finishes
  that first, so the next capture may wait for it, within its own
  10-second limit.
  The element is copied just after the pick, not at the pick itself: a
  large element, or one waiting for its images, may be copied with changes
  the page made meanwhile in answer to later pointer, keyboard or scroll
  input (its `:hover` styles once the pointer moves to the composer, say).
  Holding the copy to the picked state under such input is deferred to
  ROLL-20.
  When the capture fails (for example a canvas tainted by a cross-origin
  image, an element with no area, focus on any page element when it is
  picked (so a keyboard pick, too), which the composer then takes, so focus
  styles and blur handlers could change it before it is copied, a
  scrolled box in the element, which the
  copy would show unscrolled, a shape inside an SVG drawing rather than the
  drawing, a drawing that loads a resource from outside the page (an
  `href`, or a `url()` or `src()` in a style or
  presentation attribute, an inherited value or its own `<style>` text,
  that is neither a `#fragment` nor a `data:` URL; an `@import`; an
  `image-set()`), holds HTML in a `<foreignObject>`, has
  padding or a border, or that the page styles in a way its copy cannot reproduce,
  an inline element inside a scaled or rotated box, or a capture over 10
  seconds) the comment is still sent, without a screenshot and with the
  reason in `screenshotUnavailableReason`.

  `modern-screenshot` is bundled into `dist/` (its licence is in
  `THIRD-PARTY-NOTICES.md`) rather than imported, so a Vite dev server has no
  extra dependency to discover, and the page needs no reload on first load.
  The bundled copy is patched (`patches/modern-screenshot@4.7.0.patch` at the
  repository root, applied by pnpm) to escape the id of a `<use href="#…">`
  target before it builds a selector, so an icon sprite id such as
  `ph:sparkle` no longer fails the capture.

The page URL is filed as for slot reports. While Send waits for the
screenshot, Cancel or Escape withdraws the comment and nothing is posted.
Once it is posted it can no longer be withdrawn: Cancel is disabled, and
Escape ends comment mode but leaves the composer saying "Sending…" until the
daemon answers. On success the thread appears in the bar and comment mode
ends. A send the daemon refuses (a 4xx answer, which stores nothing) keeps
the composer open with the text and the daemon's reason, so it can be sent
again. A send that fails in the daemon (a 5xx answer, with its reason) or
gets no answer (a lost connection or no answer within 10 seconds) also keeps
the text, but says the comment may already be stored, since the daemon
stores it before its last steps and its answer: check the threads, where a
stored comment appears, before sending it again. Sends are never retried automatically.

## Evidence

With evidence enabled, a connected bar runs [catchfn](https://www.npmjs.com/package/catchfn)'s
console, error, network and WebSocket collectors (one set for the page, kept
until the last bar leaves it, which restores what they patched). Each comment
carries an evidence attachment: the events from 30 s before the comment is
sent to 5 s after, in catchfn's evidence event v1 format, oldest first. A
comment sent on its own is sent when Send is pressed, so Send waits those 5 s
before it posts ("Collecting 5 s more…"). Drafts are sent when Send all is
pressed, however long after they joined the tray: their window opens then, and
Send all waits the same 5 s before it posts them, each with that window. A
draft that fails keeps its evidence, and the next Send all opens a new window.

- Network events are request metadata only: method, URL, status, timing and
  headers, never a body. catchfn redacts sensitive URL parameters and the
  `Authorization`, `Cookie`, `Set-Cookie` and API key headers.
- Console messages and page errors (uncaught errors and unhandled
  rejections) are attached masked: anything the page wrote can hold
  credentials or source paths, so each is rebuilt from fixed fields before it
  is counted, shown or attached. catchfn records a console call's level and
  number of arguments only, never reading an argument (no getter, `toJSON` or
  proxy of a logged value runs), and the attachment holds it as a v1 console
  event with exactly one `"[Masked]"` per argument, so format strings,
  objects and any other value are replaced whole. A call with more arguments
  than a 4 MiB file could hold placeholders for is left out whole and counted
  in `omittedEvents`; a kept call never has fewer placeholders than arguments.
  Page errors are recorded by the bar itself, through the browser's own
  error event fields only: it never reads a thrown or rejected value (no
  getter, `toJSON`, conversion or proxy trap of it or its prototype chain
  runs, nor an error's own `name`, `message` or `stack` accessor), and tells
  an error from any other value with `Error.isError`. This holds only if
  the page has not replaced the built-ins the bar uses for it. Those it takes
  when it loads (`Error.isError`, `DOMException.prototype.code`, the
  `Error.prototype.stack` getter it reads a thrown error's stack with, the
  `ErrorEvent` and `PromiseRejectionEvent` getters, `addEventListener`,
  `removeEventListener` and `Date.now`) must not be replaced before then.
  Every other built-in it uses is looked up when used and must not be
  replaced at all: among them the global `Error` and its `stack`, which the
  bar's stack-style probe reads the first time evidence is masked or an
  error recorded (possibly before any error), and `Reflect`, `Object`,
  `Array` and `Math`. A replacement runs in the built-in's place. A DOMException, which
  Firefox's `Error.isError` also accepts, keeps stack locations only from a
  `stack` of its own; without one, its stack is `"[Masked]"`. An error event keeps its source
  (`error` or `unhandledrejection`) and time; its message, name, value and
  script URL become `"[Masked]"`, its `lineno` and `colno` are kept as
  numbers, and its stack keeps only each frame's numeric location, one
  `[Masked]:<line>:<column>` per line (at most 50), or is `"[Masked]"` when
  no frame has one. A Chromium (V8) stack is always masked whole, for both
  sources: V8 writes its header from the error's name and message, which can
  span lines shaped like frames, when the stack is first read, and the page
  can change both afterwards, so where the header ends cannot be verified.
  In Chromium, the error event's `lineno` and `colno` tell where an uncaught
  error was thrown. A Firefox or Safari stack (`<function>@<source>:<line>:<column>`
  lines, with no header) keeps each frame's numeric location for both
  sources; a line is a frame only when its first `@` has no whitespace on
  either side and it ends with the location. The bar tells the engine's
  style once, from a stack it writes itself; when that stack is empty, of
  another shape, or written while a `prepareStackTrace` formatter is
  installed, every stack is masked whole. A page can still supply
  numbers, by writing frame-shaped lines into an error's `stack` itself or
  dispatching an error event with its own `lineno` and `colno`. Only there
  is a stack read at all, and only as the engine wrote it, never through an
  accessor the page put on the error; a frame whose source is a URL keeps its
  location, never the URL. Nothing is
  kept by guessing
  which values are sensitive.
- If catchfn cannot load on the page (it reads globals such as
  `XMLHttpRequest` when it loads), the bar works without evidence: comments
  are sent with an empty attachment.
- The bar's own traffic is left out: its daemon's requests and WebSocket, and
  the dev server's `/__iterbar/` endpoints. A screenshot's image and font
  requests, made when an element is picked, go through the page's `fetch` and
  are recorded as page requests.
- The composer's "Attach console and network evidence" box (ticked for each
  new comment) shows how many events the last 30 s hold; unticking it sends
  the comment without evidence. Each draft in the tray that keeps its evidence
  shows how many events the last 30 s hold, and a Remove evidence button. A
  sent thread shows its count in the inbox.
- The file is UTF-8 JSON, at most 4 MiB (the oldest events are left out past
  that and counted, as is any console call too large for it): `{ "schemaVersion": 1, "window": { "start", "end" }
  (epoch ms), "omittedEvents", "events": [...] }`. The item's
  `evidence.window` has the same window as ISO timestamps and the number of
  events attached.
- Evidence capture is off by default. Opt in with `iterbar({ evidence: true })`
  in Vite, `mountIterbarBar({ evidence: true })`, or the bar's `evidence` property.
  Set the property to `false` to stop collection and discard pending evidence. From then on no
  comment is posted with evidence: drafts in the tray lose theirs, and a Send
  or Send all still collecting stops and posts without.

## Connection

The daemon URL must be `http://127.0.0.1:<port>` with nothing after it, and
the token must be 64 lowercase hex characters; otherwise the bar never sends
a request. Without either value, it still switches slots and shows that
feedback is unavailable.

If the event stream drops, the bar reconnects with backoff (1 s up to 30 s,
reset only after a listing succeeds) and lists the threads again. Only the
latest slot report is ever retried. A page whose origin is not registered with
`POST /origins` cannot read any daemon response, so it keeps retrying and
says so. A rejected token (`401`) stops the bar until it gets a new token.
Removing the element closes the stream and cancels every timer.

## Layout, keyboard and styling

- **Ctrl/Cmd+.** expands or collapses the toolbar from anywhere on the page;
  expanding moves focus to the Comment button, collapsing moves focus that was
  in the toolbar to the logo (Alt+Shift+I does the same). **C** toggles comment mode by default. Neither shortcut applies while focus is
  in a text field, a `select`, an editable element, a custom element whose
  shadow root the bar cannot read (or that has none), or a built-in element that can host a shadow root (a
  `div` or `section`, for example) with no `tabindex` and no open shadow root:
  the bar cannot tell whether it hosts a closed root that holds a field. That
  includes a scroll container the browser lets the keyboard focus on its own.
  The toolbar's buttons still work. A built-in element of that kind (a `div`,
  `section` and so on) that is not editable and has a `tabindex`, such as a
  scroll container given one so the keyboard can scroll it, keeps both
  shortcuts even if it hosts a closed shadow root. Focus on a field inside
  such a root shows only as its host, so there C toggles comment mode and its
  default action is prevented (the letter is not typed, though the field's own
  key listeners still see the key); a host whose closed shadow root holds a
  field should have no `tabindex` (the field takes focus itself) or be
  a custom element. **Escape** leaves comment mode, cancels a draft being edited,
  clears an inbox selection, or closes the open panel and returns focus to its
  button.
- The Dev sheet's shortcut comes from the project's controls config. It
  follows the keyboard shortcuts setting, and a combination with Ctrl or Cmd
  also works in a text field (except with AltGr, which is typing). Letters,
  digits and punctuation are matched by their place on the keyboard, so Alt
  (Option) and Shift combinations such as `Mod+Shift+/` or `Mod++` work.
  A key press that matches it, held down or not, goes to the Dev sheet alone:
  the bar's other keys never see it, and nor do the page's handlers, except a
  capture-phase listener on `window` the page added before the bar. Closing the
  sheet with it returns focus to the Dev button when focus was in the bar.
- Set the `commentShortcut` mount option or element property, or the
  `comment-shortcut` attribute, to a single letter to replace **C**. An empty
  string disables the bare shortcut. The Comment button still toggles comment
  mode and its tooltip shows the configured key when there is one. Unsupported
  values on the element or mount option use the default **C**.
- Every control is a native button, select or summary, so it can be reached
  with Tab in visual order (the toolbar, then the open panel), and each one
  shows a focus ring. Counts, the connection and what a send did are
  announced to screen readers. While **Send all** sends, focus that was on it
  (or on a draft being sent) waits on the panel's Close button. When the send
  succeeds with no warning and empties the tray while Drafts is still open, the
  inbox opens, and focus moves to its filter unless you moved focus out of the
  panel meanwhile.
- The toolbar sits 20 px above the bottom edge. While it is awake, a grab
  handle shows at its start: drag it to move the toolbar anywhere along the
  bottom edge (it stops at the margins), or focus it and press ← and → (Shift
  for bigger steps), Home or End. The position is kept as a share of the room
  between the margins, so the toolbar stays in view at any window width. The
  panel above it is placed by the same share over its own width, so it stays
  in view too. Past two thirds of the way along, the toolbar runs right to
  left. Expanding it never moves the logo: the toolbar grows away from it,
  and what does not fit wraps onto a row above.
- The position, whether the toolbar stays expanded, the open panel, the inbox
  filter and the agent chosen in "Use with your agent" are saved in local
  storage under `iterbar:toolbar:<project>` when the bar is given a `project`
  (the Vite plugin passes the project's root), or `iterbar:toolbar` for the
  whole origin otherwise. The toolbar and panel take pointer events only
  where they are drawn.
- Every toolbar control has an accessible name and a tooltip, shown on hover
  (after a short delay) and on keyboard focus: a short label, its shortcut
  where there is one, and for some a line that explains it.
- The Help button (a question mark at the toolbar's end) opens the setup
  sheet. Its top shows the connection: a dot, its label and what it means.
  "Connected" means the bar's link to the project's Iterbar daemon is open, so
  comments are saved for a coding agent, which reaches the same daemon on its
  own through `iterbar mcp`; offline, comments stay as drafts, and the Help
  button carries a red dot. Below it, for Claude Code, Codex, Cursor or another
  MCP client: the one-time `npx iterbar init` command, to run in the project's
  folder (named when the bar knows it). In a pnpm project, which gives a
  package's command only to direct dependencies, it is two steps: `pnpm add -D
  @iterbar/cli` (`pnpm add -Dw @iterbar/cli` at a workspace root), then, once that has
  succeeded, `pnpm exec iterbar init`. When the dev server reports the CLI it
  runs, a third form runs that one (`node <its path> init`). The `npx` and `pnpm`
  commands carry no `cd`, `&&` or quoting, so they run unchanged in POSIX shells
  and Windows PowerShell; the `node` form quotes its path for the shell it is
  written for, and a Windows path is labelled as a PowerShell command.
  Then a prompt to paste, and the same setup by hand, each with a copy button.
  The draft tray links to it too.
- On a page without variants, Variants lists the pages that have some, with
  each page's variant and slot counts (from the daemon's `GET /slots`: pages
  opened with the bar since the daemon started), each a link to that page.
- Styles stay inside the shadow root. The host resets every inherited
  property with `!important`, which a page rule cannot override, so page CSS
  cannot hide, move or restyle the bar. The bar is shown in the top layer
  (a manual popover), so a `transform`, `filter`, `opacity` or `contain` on
  `html`, `body` or any other ancestor cannot move, cover or hide it, and it
  cancels any `zoom` it inherits.
- Light and dark themes follow `prefers-color-scheme`.
- It looks like the 21n apps: the tidigit iris colour scheme's tokens from
  `@21n/theme`, the Twenty One Native typeface from `@21n/fonts` and Phosphor
  Light icons from `@iconify-json/ph` (`scripts/phosphor-icons.mjs` writes the
  icons it uses into `src/phosphor.ts`).
- The bar never loads a remote resource of its own. The build bundles its two
  Twenty One Native weights as data URLs and registers them under a family
  name of its own, so the page's fonts are unchanged; icons are inline SVG.
  Its network traffic goes to the daemon, except that a screenshot re-reads
  the images and fonts the picked element already uses.

## Tests

- `pnpm test`: unit tests for stored state, composer placement, labels, merging, URL handling, text
  excerpts, screenshot scaling and the evidence window.
- `pnpm test:browser`: Playwright tests in Chromium, against a fake daemon
  built from Playwright routes and against the real daemon from the
  `@iterbar/cli` package. Install the browser once with
  `pnpm exec playwright install chromium`.
