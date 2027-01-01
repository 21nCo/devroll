# @designplane/vite

The Designplane Vite plugin. In `vite dev` it serves every frame file of the
project as a page of its own, so the Designplane canvas can show each one as a
live tile, and it connects the dev server to the project's Designplane daemon.
`vite build` and `vite preview` do not use it: a build contains nothing from
it.

```ts
// vite.config.ts
import { designplane } from "@designplane/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [designplane()],
});
```

When the dev server starts it prints `Designplane canvas: <url>`. Open that
address to see the canvas. It is a file only your user can read; the bare
`http://127.0.0.1:<port>/` does not open the canvas.

## Frames

A frame is a Svelte or React component file under `src/design`:

```text
src/design/landing/hero.frame.svelte   ->  landing/hero
src/design/pricing/table.frame.tsx     ->  pricing/table
src/design/card.frame.svelte           ->  _/card
```

The component is the file's default export. Names are lower-case letters,
digits and hyphens. Writing the file is enough: there is no registration
step, and a new file is picked up while the server runs.

The plugin serves:

| Path | What it is |
| -- | -- |
| `/__designplane/frame/<screen>/<name>` | The frame, mounted on an otherwise empty page. An unknown name gets a `404` page that lists the frames there are. |
| `/__designplane/screen/<screen>` | The whole screen: every frame of the folder on one page, top to bottom, each with the same setup and wrapper. The order is the layout file's (`designplane.json`); frames it does not list come last, by name. Svelte and React frames can share the page. An unknown screen gets a `404` page that lists the screens there are. |
| `/__designplane/screens.json` | `{ "screens": [{ name, path }] }`: every screen with the app path its layout entry gives it, or `null`. |
| `/__designplane/frames.json` | `{ "frames": [...] }`: every frame with its id, file, framework and warnings. |
| `/__designplane/config` | `{ daemonUrl, canvasUrl }` for the dev server's own pages. It never holds the daemon's token. |

All five are below Vite's `base`.

### Places of plugins

The plugin interface is **experimental** and may change without notice. A place of a plugin that is on for the project
is at `/__designplane/place/<plugin>/<place>?brand=<id>&asset=<type>&theme=<light|dark>&size=<whole|close>`. The answer
is a small page of Designplane's own; the plugin's page is in a frame inside it. That page runs no script and loads
nothing: the rule it is sent with and the sandbox of its frame each see to it. Links, hover effects and text selection
do not work inside a place.

### Links between screens

A screen can have the path it will get in the app: `"path": "/pricing"` on its entry in the layout file, set from
the canvas (the path field beside the screen's title) or with the `set_layout` tool. Two screens cannot share a
path. On a frame's page and on a screen's page, a click on a same-origin link whose path is a screen's path
(below `base`; a trailing slash makes no difference) leads to that screen instead of the app's real route:

- In a tab of its own, the page loads `/__designplane/screen/<other>`, with the link's query and fragment and the
  variants (`iterbar=`) the preview was opened with. Back and forward work as between any two pages.
- In a tile on the canvas, the tile stays on the page its label names; the canvas moves to the other screen's
  tile and marks it.

A link to the screen the page already shows scrolls to its fragment. Links to any other path, links that only
name a fragment, clicks with a modifier key and links with `target` or `download` are the browser's, as before.
The app's own pages are never changed: only the previews stand in for the app.

A frame renders through the project's own dev server, so it uses the
project's components, styles and tokens, and updates through hot reload. It
runs outside the app's router: in SvelteKit, `$app/*` imports and load data
are not available in a frame. Show such a screen as a route tile instead.

## Project config

`designplane.config.ts`, `.js`, `.mjs` or `.json` at the project root. Every
field is optional.

```ts
// designplane.config.ts
export default {
  framesDirectory: "src/design",
  setup: ["src/app.css"],
  wrapper: "src/design/Wrapper.svelte",
};
```

- `framesDirectory`: where frame files are, relative to the project root.
- `setup`: stylesheets or modules imported before every frame, in order.
- `wrapper`: a component rendered around every frame. It receives the frame
  as its children: the `children` snippet in Svelte, the `children` prop in
  React. A Svelte wrapper wraps Svelte frames only, and a `.tsx`, `.jsx`,
  `.ts` or `.js` wrapper wraps React frames only.

Paths must stay inside the project. Changing the config restarts the dev
server.

## Plugin options

```ts
designplane({
  projectRoot: "..",
  framesDirectory: "src/design",
  origins: ["https://my-tunnel.example"],
});
```

- `projectRoot`: the project the daemon serves, relative to Vite's root.
  Defaults to Vite's root. Use the directory `designplane dev` and your
  coding agent run in.
- `framesDirectory`: overrides the config's `framesDirectory`.
- `origins`: more origins the dev server's pages are opened from, such as a
  tunnel, besides the URLs Vite prints and `server.origin`.

## App pages as tiles

The canvas can also show any page of the running app. For that, the page
loads a small client that answers the canvas. In a plain Vite app the plugin
adds it to every HTML page Vite serves. SvelteKit renders its own HTML, so
import it from `src/hooks.client.ts` (`designplane init` adds this line):

```ts
// src/hooks.client.ts
import "@designplane/vite/client";
```

In `vite dev` the plugin resolves `@designplane/vite/client` to the tile
runtime. Anywhere else (a build, a server render, a config without the
plugin) it is an empty module.

The runtime does nothing unless the page is inside an iframe and its URL
fragment is the one the canvas writes (`#dp=<nonce>&parent=<canvas origin>`).
Then it:

- answers only the canvas the dev server knows about, on the origin named in
  the fragment, and only messages that carry the fragment's nonce;
- reports the page's Iterbar `Variants` slots, read from
  `window.__ITERBAR__`, when the page has any;
- lets the canvas pick an element and returns its selector, text, position
  and a PNG of it.

A tile whose app forbids framing (`frame-ancestors` or `X-Frame-Options`)
cannot be shown in the canvas.

## With and without Iterbar

`@designplane/vite` works on its own and has no Iterbar dependency.

- Source locations of picked elements come from the `data-iterbar-src`
  stamps that `@iterbar/vite` adds in `vite dev`. Without that plugin a pick
  still has its selector, text and screenshot, but no file and line.
- Variants come from `@iterbar/react` or `@iterbar/svelte`. Without them a
  frame has no slots, and the canvas shows it as one tile.
- With `@iterbar/vite` in the same config, the Iterbar bar is left out of
  pages the canvas shows as tiles. It still shows when you open the same
  page on its own.

```ts
plugins: [sveltekit(), iterbar(), designplane()],
```

## The daemon

Each project has one Designplane daemon, on `127.0.0.1` with a random port
and a new token on every start, recorded in `.designplane/daemon.json`. When
the dev server starts listening, the plugin:

1. uses the daemon that file names, if it answers;
2. otherwise starts one in the dev server's process through
   `@designplane/cli`. If the CLI is not installed it prints
   ``Run `npx designplane dev` to start the Designplane canvas.`` and the dev
   server carries on;
3. registers the dev server's origins with the daemon, and does so again
   whenever a page asks for `/__designplane/config`, so a daemon that
   restarted is found again.

A daemon the plugin started stops when the dev server closes.

`.designplane/` holds the daemon's token, so the dev server never serves it:
the plugin adds it to `server.fs.deny` and refuses any request for it,
whatever the URL looks like. Keep `.designplane/` out of Git.

## Requirements

Vite `^7.3.8` and Node.js 22.13 or later. Frames need the project's own
framework plugin (`@sveltejs/vite-plugin-svelte` or SvelteKit for Svelte 5,
`@vitejs/plugin-react` for React 18 or later). macOS and Linux.
