# Designplane canvas: design notes

The canvas app is what the Designplane daemon serves at `/`. It shows the project's frames and chosen app routes as live tiles, and a chat with a local coding agent beside them.

## Layout

```
┌──────────────────────────────────────────────────────────────────────────────┐
│ Top bar (44px): project · dev server │ working · Comment · Widths · Zoom ·   │
│                                      │ Check · Agents · scheme · ? · panel   │
├───────────────────────────────────────────────────────┬──────────────────────┤
│ Canvas (pan and zoom)                                  │ Right panel (380px,  │
│   SCREEN TITLE                                         │ 320 to 640, can hide)│
│   Whole screen  n frames, top to bottom                │  Threads │ Chat      │
│   ┌ Screen·390 ┐ ┌ Screen·768 ┐ ┌ Screen · 1440 ─────┐ │  thread list, or the │
│   └────────────┘ └────────────┘ └────────────────────┘ │  chat of one thread  │
│   frame name  path  [↑][↓] [slot · n] [Choose winner]  │                      │
│   ┌ name · 390 ┐ ┌ name · 768 ┐ ┌ name · 1440 ───────┐ │                      │
│   │   iframe   │ │   iframe   │ │      iframe        │ │                      │
│   └────────────┘ └────────────┘ └────────────────────┘ │                      │
│   APP ROUTES   [+ Add route]                           │                      │
└───────────────────────────────────────────────────────┴──────────────────────┘
```

- The panel is the only heavy chrome. The canvas has one flat background and no grid; tiles are white pages with a one-pixel edge.
- Placement is automatic: one group per screen, one block per frame, a row of tiles per width, and one more row per variant of the frame's first slot that has several. Route tiles come last under "App routes".
- A screen with more than one frame starts with a "Whole screen" block: the dev server's page of all its frames, top to bottom, at every width. Its tiles are ordinary tiles (open in a tab, reload, screenshot, hide, comment), so the whole page needs no chrome of its own. It shows each slot's default until the owner selects a frame tile on a variant row; the whole page then shows that variant. A comment made there is anchored to the frame the element comes from.
- The frames of a screen are in the layout file's order, which is also their order on the whole page. Two icon buttons in a frame's header, "Move up" and "Move down", change it; they pass hidden frames and are disabled at the ends. There is no drag to reorder: the canvas pans on drag.
- Group titles, frame headers, tile bars and comment pins keep their size on screen at every zoom. The layout gives each of those rows its height in screen pixels at the current zoom (40, 32 and 28), so no label runs into the row below it; zooming keeps the tile under the pointer in place. A tile bar drops its hint, then its buttons, then its width label, as the tile gets narrow on screen.
- A page takes pointer input only after it is selected and clicked again (or while commenting). Until then scrolling and dragging over a tile move the canvas, which is what makes a canvas of iframes pannable.

## Tokens

Colour, radius, type and spacing come from one UIfn theme, built in `src/theme/palette.ts` with `createThemeFromPalette` and mounted on the root element with `mountTheme`. That file is the only place with colour literals: neutral surfaces and one indigo accent, the look Iterbar and Diffpanel use. Light and dark follow the system until the owner picks one (stored under `designplane:appearance`; `public/assets/first-paint.js` applies it before the first paint).

Tailwind 4 reads the same variables. `tailwind.config.js` loads `@uifn/theme-tailwind`'s preset (`createTailwindPreset({ themeSelectors: [] })`), and `src/app.css` adds short role names in a `@theme inline` block and removes Tailwind's own palette, so a class can only name a token:

| Tailwind name | UIfn variable | Used for |
| --- | --- | --- |
| `canvas` | `--uifn-color-surface-canvas` | the canvas background |
| `surface` | `--uifn-color-surface-depth-1` | top bar and panel |
| `raised` | `--uifn-color-surface-raised` | tiles, cards, floating bars |
| `sunken` | `--uifn-color-surface-sunken` | code blocks, hovered icon buttons |
| `line`, `line-strong` | `--uifn-color-border-default`, `-strong` | edges and dividers |
| `fg`, `muted` | `--uifn-color-text-primary`, `-muted` | text |
| `accent`, `accent-soft`, `accent-text`, `on-accent` | `--uifn-color-accent-*` | selection, pins, the working marker |
| `danger`, `warning`, `success` (+ `-soft`) | `--uifn-color-<tone>-solid`, `-subtle` | status |
| spacing unit | `--uifn-space-1` (4px) | every gap and padding |
| `rounded-sm … xl` | `--uifn-radius-*` | corners |
| `text-xs … lg` | `--uifn-typography-size-*` | type sizes |
| `font-sans`, `font-mono` | `--uifn-typography-family-*` | Twenty One Native, system mono |

Stacking has five named steps (`--z-tile-shield`, `--z-pins`, `--z-tile-header`, `--z-canvas-hud`, `--z-chrome`); UIfn's dialogs, menus and tooltips sit above all of them.

Controls are UIfn Svelte components: Button, Badge, Input, and the composed Menu, Dialog, Tabs and Tooltip. Icon-only controls are UIfn tooltip triggers. The chat, the thread list and the agent homes are the shared `@devroll/iteration/ui` custom elements; the `.dp-iteration` class maps the `--devroll-*` properties they read onto the same UIfn variables. Icons are Phosphor Light paths from `@iconify-json/ph` 1.2.2 in `src/ui/icons.ts`. The agent marks (Claude Code, Codex) are single-colour paths in the shared `AGENT_MARKS` table, drawn in the text colour; an agent without a mark gets the robot.

CSS layer order is `theme, base, uifn, components, utilities`: UIfn's styles sit above Tailwind's reset and below the app's own rules and utilities.

## Projects

A project has its own daemon, port and canvas, so several projects are several addresses. The project name at the left of the top bar is a menu button: "This project" (ticked), up to eight "Other projects" with a filled green dot when running and a hollow one when stopped, then "All projects…". Choosing a running project opens its canvas in the same tab, as a switcher does; Back returns. Choosing a stopped one opens "All projects", where starting shows its progress.

"All projects" is a dialog, 720 px wide. One card per project: name (and a "This project" badge), the folder in monospace with the home folder as `~`, then one quiet line with the status (green dot and the address, hollow dot and "Stopped", or a spinner and "Starting the canvas"), the screens and frames counted on disk, and when it was last opened. On the right: "Open" (primary; same tab, Ctrl or Cmd and click for a new tab) for a running project, "Start" for a stopped one, "Stop" beside "Open" only for a project this canvas started (it asks in the card first, then shows a spinner and "Stopping the canvas"), and a bin button, "Forget", which asks in the card and says that the folder stays. A start or stop that fails leaves its reason under the card. With no other project there is a dashed empty state. The foot of the dialog is "New project": the `designplane new` command in a sunken row with a Copy button, because creating a project means installing packages, which the canvas does not do. The list is read when the dialog opens and every four seconds while it shows.

The canvas never holds another project's token: it links to the other daemon's own page, which lets in a top-level navigation as it does for a typed address.

## The chat panel

The panel keeps its two tabs, Threads and Chat. Inside Chat a title row names the open thread ("New chat" or "New comment" before the first message) with a back arrow to the list. "New chat" (also `N`) is the panel's one standing action.

- **Composer.** One rounded box at the bottom with a focus ring. Top: the picked element as a chip (thumbnail, `path:line`, remove). Middle: the message field, three lines tall, growing to 40% of the chat's height and then scrolling. Bottom, inside the box: the agent button on the left, Send on the right with a caret menu holding "Send without running the agent". While a turn runs, Send is replaced by Stop. Enter sends, Shift+Enter adds a line, Ctrl or Cmd+Enter also sends, Esc leaves the field; Enter that confirms an input method's suggestion never sends. Under 360 px Send shows its icon only.
- **Agent button.** Shows the agent home, the model when it is not the default ("Work · opus") and a lock when read-only; "Choose an agent" in the accent colour when there is none, and Send is then disabled with the reason in its tooltip. It opens a panel with the homes grouped by agent (account, version, what is wrong), "Manage agents…" (opens the Agents dialog), the model (Default, the agent's known models, or a custom name) and the permission (Can edit or Read-only, one line of explanation; the Codex note appears only once the thread has started).
- **Conversation.** The owner's messages are bubbles on the right, led by the thumbnail and the element chip. The agent's replies are full width under a quiet line (agent, home, time) and render paragraphs, headings, lists, bold, inline code and code blocks; all of it becomes text nodes, never markup. A running turn is one activity line ("Editing hero.frame.svelte…") that opens to the tool calls, then the text as it streams. An approval is a card in the conversation: tool, the exact command in a scrollable monospace block, Allow and Deny. A failed or stopped turn is a one-line notice. "Undo last turn" sits under the reply it undoes and asks first, saying it restores the project folder.
- **Empty chat.** A headline and four starter prompts that fill the message field; they change when an element is picked.
- **Thread list.** A row is a status mark (dot, spinner while an agent works, tick when done), the title, the anchor `path:line`, the time, and "Working". Hover or focus shows a "…" menu: Resolve or Reopen, Archive, Delete (Delete asks in the row). Hovering a row highlights its pin on the canvas.

A tab that runs an older canvas app than the daemon serves reloads itself when the socket reconnects or the window gets focus; if the owner is typing, the top bar shows "Update ready, reload" instead.

The elements read these properties, all set in `.dp-iteration`: `--devroll-bg`, `-surface` (sunken fills: bubbles, code, hover), `-raised` (composer, menus), `-border`, `-border-strong`, `-text`, `-text-muted`, `-accent`, `-accent-text` (text on the accent), `-accent-fg` (accent-coloured text), `-accent-soft`, `-danger`, `-success`, `-radius`, `-radius-lg`, `-shadow`, `-font`, `-mono`.

## References

- **FLORA (canvas of tiles with a prompt bar).** Taken: a calm, borderless canvas where the content tiles are the only objects; small labels above each tile instead of framed cards; a floating bar on the canvas for the current mode. Not taken: a prompt bar on the canvas itself, because the chat lives in the panel and needs the thread history beside it.
- **Figma (comment pins with a thread panel).** Taken: the comment mode on `C`, numbered pins anchored to the thing commented on, pins that keep their size while the canvas zooms, a pin opening its thread in the side panel, and the open thread's pin drawn highlighted. Also the zoom shortcuts (`Shift+0`, `Shift+1`, `Shift+2`).
- **Cursor, GitHub Copilot, Figma Make, Tines (agent chat; looked up on Mobbin).** Taken: one composer box with the model button and Send inside it and starter prompts beside it (Cursor); the attached context as a removable chip at the top of the box (Copilot, Figma Make); the owner's message as a right-hand bubble and the agent's reply full width under a quiet "worked" line that opens to the steps (Tines, Figma Make).
- **Webflow (canvas beside a right panel).** Taken: a slim top bar with the width presets and the page status, the canvas filling the rest, and one resizable right panel with tabs that can be hidden to give the canvas the whole window.

## Screens and states to review

Canvas
1. Reading the project (first load).
2. Daemon not answering (first load failed), with the command and "Try again".
3. Waiting for the dev server (no dev server origin), with the command to run.
4. No frames yet: the frames directory, "New chat", the six-line sample in the project's framework, and "Add an app route".
5. Tiles: frame rows at each width; variant rows; the "App routes" group with "Add route".
6. A tile not yet in view ("Loads when it comes into view"), loading, connected, not connected after six seconds (banner over the page), and a page error (red banner).
7. Tile selected (accent edge, bar buttons visible) and tile in use, from the first press in its page (strong accent edge).
8. Whole screen: the first block of a screen with several frames, at each width; after "Move up" or "Move down" the frame blocks and the whole page are in the new order; hidden (listed as "name (whole screen)" in the hidden menu).
8. Frame header: name and file path, the two move buttons (one disabled on the first and last frame, none when the screen has one frame), warning chip with the warnings in a tooltip, slot chip with the "Choose winner" menu, "+N more", "Agent working".
9. Focus view of one frame (every tile, "All frames" bar).
10. Comment mode (crosshair, the bar at the top of the canvas), a picked element, pins on tiles (open, done, highlighted).
11. Hidden frames menu (bottom left) and the notice (bottom centre; plain and danger).

Top bar
11a. Project menu: this project only; other projects running and stopped; more than eight others.
12. Dev server badge: address, "Waiting for the dev server", "Daemon not answering, retrying".
13. "Agent working" chip and its menu of running threads.
14. Widths menu, zoom menu, colour scheme menu.

Right panel
15. Threads tab: "No threads yet", and the thread list (a working row, a done row, the row menu, "Delete?").
16. Chat tab: a new general chat with starter prompts, a new comment with the picked element attached, an open thread, a running turn with its tool calls, an approval card, a failed turn, the undo question, no agent chosen, the agent panel, the send menu.
17. Panel resized to its narrowest and widest, and hidden.

Dialogs
18. Agents: homes grouped by agent under the agent's mark; each home is a card with its label, directory, and a dot status for version, sign-in and tools. The home new threads use has the accent border and a "New threads" badge; the others offer "Use for new threads". A home that cannot run says what to do with the command to copy (install, update, or sign in with that home's directory); a home without the tools has "Register tools" and one line on what it writes. Remove asks first. "Add agent home" opens one form: agent, label, directory, with the environment variable the directory stands for. Empty list and failed request.
19. Check: checking, no problems, a count line and problems grouped by kind, failed.
20. Add an app route: labelled path field with an example, and the message for a path that cannot be used.
21. Choose the winner (the message the agent gets, Cancel and "Start the thread").
22. Keyboard shortcuts, grouped: canvas, comments and chat, general.

23. All projects: reading; the list could not be read ("Try again"); only this project (empty state); running and stopped projects; a project starting; a start that failed; a project that can be stopped, the "Stop?" question, a project stopping, a stop that failed; the "Forget?" question; the command copied.

Every state exists in light and dark.
