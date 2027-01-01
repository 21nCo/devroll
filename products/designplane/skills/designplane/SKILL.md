---
name: designplane
description: Design screens with the user on Designplane, a canvas of live frames rendered by the project's own dev server. Use when a user asks to design, draft or explore a screen, section or component as frames, to show alternatives side by side, to answer threads left on the canvas, to move a finished frame into the app, or to add a brand's pictures (assets) and see them in the places of a plugin.
---

# Designplane

Designplane shows the project's frames as live tiles on a canvas. A frame is a real component file in the project,
rendered by the project's own dev server, so it uses the project's components, styles and tokens. The user watches
the canvas: a frame you save appears or updates there by hot reload a moment later. The user points at elements and
writes in threads beside the canvas; you change the code and answer in the same thread.

You reach Designplane through the `designplane` MCP server's tools. Never read or write `.designplane/` yourself.

## Prerequisites

1. The `designplane` MCP tools are available (`list_frames`, `list_projects`, `read_frame`, `write_frame`, `delete_frame`,
   `screenshot_frame`, `get_selection`, `set_layout`, `promote_frame`, `check`, and the thread tools `list_threads`,
   `get_thread`, `reply`, `set_status`, `claim_thread`, `release_thread`, `wait_for_thread`). If they are not, ask the
   user to run `npx designplane init` in the project.
2. The daemon runs. Call `list_frames`. If it fails with error code `daemon_unavailable`, ask the user to run
   `npx designplane dev` in the project (or to start the dev server, whose plugin starts the daemon), then retry. Do
   not start long-running processes yourself unless the user asks you to.

## Frames

- A frame is `<framesDirectory>/<screen>/<name>.frame.svelte` or `.frame.tsx`; `framesDirectory` defaults to
  `src/design` and `list_frames` reports it. The frame's id is `<screen>/<name>`, for example `landing/hero`.
- Screen and frame names are lower case: letters, digits and hyphens, starting with a letter or digit. One folder
  level only. A screen groups the frames of one page or flow.
- The canvas also shows each screen whole: one page with every frame of the screen stacked top to bottom, so write
  the frames of a page as its sections (nav, hero, pricing, footer). The order is the layout's frame order for that
  screen; a new frame goes last. Change it with `set_layout` (`screens: [{ name, frames: [ids in page order] }]`).
- A screen with a path is a page. Give each page-like screen the path it will have in the app with `set_layout`
  (`screens: [{ name: "landing", path: "/", frames }, { name: "pricing", path: "/pricing", frames }]`; no two
  screens may share a path). A screen you leave out stays as it is, and a screen sent without `path` keeps its path:
  send `path: null` to remove one. `list_frames` shows each screen's path. Write links between pages as plain
  links to those paths (`<a href="/pricing">`): in a preview such a link leads to the other screen's preview instead
  of the app's real route, and it is already right when the frames are promoted. A link to a path no screen has
  goes to the app as before.
- The file's default export is the component. It takes no props: a frame shows one state with its own sample data.
- Frames are presentational. Do not import `$app/*`, private environment modules, server-only code or `node:*`;
  `write_frame` reports such imports as diagnostics. Do not fetch data or rely on a route's `load`.
- Follow the framework the project already uses. Look at existing frames and app components before writing.

## Write a frame

1. Call `list_frames` once to learn the frames directory, the existing frames and whether a dev server is registered.
2. Read the project's own building blocks before designing: its components, its stylesheet or Tailwind theme, its
   tokens and fonts. Import and use them. Do not restate colours, spacing or type sizes the project already names.
3. Call `write_frame` with the whole file. One call saves the file, returns diagnostics and returns a 1440 px
   screenshot. That is all a normal step needs: do not follow it with `read_frame` or `list_frames`.
4. Fix every diagnostic with severity `error` before going on. Look at the screenshot and fix what looks wrong.
5. Check the narrow widths once the design has settled, not after every edit: one `screenshot_frame` call with
   `widths: [390, 768]`. The frame must work at 390, 768 and 1440: no horizontal scrolling, readable text, tap
   targets that are not cramped.
6. When a screen has several frames, look at the page they make together: one `screenshot_frame` call with
   `id: "screen:<screen>"` (for example `screen:landing`) returns the whole screen. Fix the order with `set_layout`.

To change an existing frame, call `read_frame`, then `write_frame` with the complete new source and the `sha256` you
read as `expectedSha256`, so a change the user made meanwhile is not overwritten. On a `conflict` error, read again.

Keep the number of tool calls low. Pass `screenshot: false` for an intermediate save you will not look at. When
`screenshot_frame` returns `unavailableReason`, tell the user the command it names once and carry on without images.

## Show alternatives

When the user asks for options, or a design question has more than one good answer, show two or three alternatives
in one frame through Iterbar's `Variants` component instead of writing several frames or asking in prose:

```svelte
<script>
  import { Variants } from "@iterbar/svelte";
  import HeroCalm from "./HeroCalm.svelte";
  import HeroBold from "./HeroBold.svelte";
</script>

<Variants slot="hero" variants={{ calm: HeroCalm, bold: HeroBold }} default="calm" />
```

In React, import `Variants` from `@iterbar/react` with the same props. Give variants names that say how they differ
(`calm`, `bold`, `compact`), not `v1` and `v2`. Make them differ in a way the user can see at a glance. Two or three
is right; more is noise. See one with `screenshot_frame` and `variants: { "hero": "bold" }`.

When the user picks one, keep only that variant and remove the `Variants` wrapper and the others. `check` fails
while a slot still has more than one variant.

## Brands, assets and places

A plugin adds places: pages in which a brand's pictures (its assets) are shown as other apps show them. Only a person
can add a plugin or switch one on. If `list_frames` returns no `plugins` and the user wants places, ask them to run
`npx designplane plugin add <folder>` in a terminal, and do not try it yourself.

1. Call `list_frames`. `plugins` gives the asset types with their exact sizes, and the places. Take sizes from there,
   never from memory. `assets` gives every asset the project has: its `versions`, the places it can be seen in (`shows`)
   and those the viewer lists for it (`viewer`). `placeProblems` says what is wrong; fix that first.
2. Edit the file that `assetsFile` names (`assets.json` in the frames directory) with your file tools. Create it if it
   is not there. Keep every entry you were not asked to change:

```json
{
  "brands": [
    { "id": "cove", "name": "Cove", "color": "#1f5f78", "assets": { "<type>": "brand/cove.svg" } }
  ]
}
```

- **A brand** needs `id` (small letters, digits, hyphens), `name`, `color` (`#rrggbb`) and `assets`, which may be `{}`.
  It may have `handle`, `domain`, `title`, `description`, `about`, `language`, `owner` and `repository`. Places show
  these texts, so add only what the project really says about itself. No other field is allowed.
- **An asset** is one entry in `assets`, under the id of its type. Make the picture (SVG, PNG, JPEG, WebP, GIF or ICO) at
  exactly the size of the type, inside the project, and give its path from the project's root. For a file each
  for light and dark write `{ "light": "<path>", "dark": "<path>" }`.
- **Versions** to choose from: `{ "versions": { "Calm": "<path>", "Bold": "<path>" } }`, each a path or a light and dark
  pair, under a name that says how it differs. The first is shown until the user chooses another.
- **To keep a winner**, put its value in place of the whole `{ "versions": … }`, then delete the files of the others if
  nothing else uses them.

3. Look at it with `screenshot_frame`. An asset at its exact size: `id: "asset:<plugin>/<type>/<brand>"`. The same asset
   in a place: `id: "place:<plugin>/<place>/<brand>"` with `asset: "<type>"`. Both take `theme` (`light` or `dark`) and
   `versions: { "<type>": "<name>" }`; a place takes `size: "close"` for its close-up. Leave `widths` out: both have a size
   of their own. Look at light and dark, and at the places in `viewer` first.
4. Call `check` before you hand off. It names an asset whose file is missing, whose type no plugin has, or whose size is
   not that of its type.

Links, hover effects and text selection do not work inside a place.

## Threads

The user's messages arrive as threads, each with the tile, width, active variants and the element they pointed at.

1. `wait_for_thread` returns the threads that need you, with the new messages in `newMessages`. Call it in a loop when
   the user asks you to stay available. Each message comes once, also one the user adds while you work, so handle all
   of them. `list_threads` with `needsAgent` shows what is still unanswered.
2. `claim_thread`, then `get_thread` for the full conversation and attachments.
3. Make the change. `get_selection` gives the element the user has selected on the canvas right now.
4. `reply` in the thread: say what you changed in a sentence or two, or ask the one question that blocks you.
   Then `set_status`. When it stays `open` after `done`, the user wrote again: wait once more. The user reads replies beside the canvas, so do not paste code into them.

## Other projects

Each Designplane project has its own canvas at its own address. `list_projects` lists every project on this machine
with its folder, whether it runs and its canvas url; it works without a running daemon. Use it when the user asks
where a design lives or which address shows another project. Every other tool works on the current project only.

## Promote a finished frame

A frame is a draft. When the user accepts it, move it into the app with `promote_frame` and a project-relative target
such as `src/lib/components/Hero.svelte` (or a folder ending in `/` to keep the name). Relative imports are rewritten
for the new place. Then import the component where it belongs and replace sample data with real props. App code must
never import from the frames directory. Finish by calling `check` and fixing what it reports.

## What not to do

- Do not edit app routes or components to try a design out; draft in a frame and promote it when accepted.
- Do not create a frame per variant, or per viewport width. One frame, responsive, with `Variants` for alternatives.
- Do not put more than one screen's worth of content in a frame, or nest folders under a screen.
- Do not add a UI library, icon set or font the project does not already use without asking.
- Do not write `designplane.json` by hand; use `set_layout` to order screens, set widths or add a route tile.
- Do not delete a frame the user has not rejected. `delete_frame` is for drafts they turned down.
- Do not start the dev server, the daemon or a browser yourself, and never ask for permission checks to be skipped.
