# @iterbar/vite

The Iterbar Vite plugin. In `vite dev` it shows the Iterbar bar on every
page, connected to the project's Iterbar daemon. In `vite build` it only
checks for leftover variants (see below) and adds nothing to the bundle, so a
production build contains no Iterbar runtime. `vite preview` does not use it.

```ts
// vite.config.ts
import { iterbar } from "@iterbar/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [iterbar()],
});
```

That is all a Vite single-page app needs: the plugin adds the bar's client
module to every HTML page Vite serves (`transformIndexHtml`).

Use `iterbar({ commentShortcut: "m" })` to change the Comment shortcut from
**C** to **M**. Set `commentShortcut` to `""` to disable the bare shortcut and
leave the key to the page.

SvelteKit renders its own HTML, so import the client from
`src/hooks.client.ts` as well:

```ts
// vite.config.ts
plugins: [sveltekit(), iterbar()],

// src/hooks.client.ts
import "@iterbar/vite/client";
```

In `vite dev` the plugin resolves `@iterbar/vite/client` to the module that
mounts the bar. Anywhere else (a build, a server render, a config without
the plugin) it is an empty module.

Slots come from the `Variants` components of `@iterbar/react` and
`@iterbar/svelte`. See `products/iterbar/examples` for a Vite and React app
and a SvelteKit app.

## Linked installs with npm

Use a Vite version that matches the plugin's `^7.3.8` peer dependency. If
your app links `@iterbar/vite` from a local checkout using a `file:`
directory dependency, `npm install` can prune extra symlinks under the
app's `node_modules` that npm doesn't manage. If your app's `postinstall`
script creates those links and they disappear after an install, run
`npm run postinstall` from the app to restore them.

## Source locations

In `vite dev`, each element written in a project source file carries
`data-iterbar-src="<path>:<line>:<column>"`, so a picked element reports
where it was written. The path is relative to the project root
(`projectRoot`, Vite's root by default), the directory the agent works in
and the root of the `sourceLocation` the daemon reports, with `/`
separators; the line and column are 1-based and point at the element's `<`. The stamps come from the
frameworks' own compilers:

- React: the plugin adds a Babel plugin to `@vitejs/plugin-react`'s
  `babel.plugins` (through its `api.reactBabel` hook), so the app needs
  `@vitejs/plugin-react`; JSX that esbuild alone compiles gets no stamps.
  Babel's location of each JSX host element (`<div>`, `<my-element>`) is
  its stamp.
- Svelte: before `vite-plugin-svelte` preprocesses or compiles a
  component, the plugin runs a Svelte preprocessor that reads the
  component with the app's own Svelte compiler parser (`svelte/compiler`
  as resolved from Vite's root) and stamps each regular element at the
  location the parser gives it. A component the parser cannot read as
  written, such as one with a `lang="scss"` style, is read again with its
  style, then also its script, contents hidden. A component the parser
  cannot read even then gets no stamps; compiling it reports the error.

Components, fragments (`<>`, `<Fragment>`), elements whose only attributes
are spreads (`<div {...props} />`), elements that already set
`data-iterbar-src`, and files outside the project root or in a
`node_modules` directory are not stamped. A stamp is the element's first
attribute, so a later spread that carries `data-iterbar-src` still
overrides it.

The plugin stamps in `vite dev` only, so `vite build` adds no stamps. A
server render in dev gets the same stamps as the browser, so hydration
matches. Vitest runs tests on a Vite dev server, so the plugin adds no stamps
there either (in the `test` mode, or wherever Vitest's own plugins are
present), and component tests see the DOM as the components render it.

## Leftover variants: `iterbar check`

In `vite build` the plugin reads every `Variants` element of the modules the
build compiles as the framework compilers parse them: Svelte components
through the app's `svelte/compiler` exactly as `vite-plugin-svelte` hands
them to the Svelte compiler (after every preprocessor, the app's and those
other Vite plugins add), Svelte script modules before they compile, React modules through `@vitejs/plugin-react`'s Babel pass. That
covers modules outside the Vite root (a sibling workspace package, reported
with a `../` path), module ids with a query and inline `<script type="module">`
of an HTML page; third-party modules in `node_modules` are not read. A
location compiled more than once (with two queries) counts each variant any of
them lists. A slot whose `variants` (or `versions`) object lists more than one
variant gets a build warning; the build still succeeds and renders each slot's
default.

`npx iterbar check` runs that build (the app's own config and plugins, writing
its usual output) and exits with code 1 while any slot has more than one
variant, so CI can block it. It fails closed: a `variants` value it cannot read
statically (a function call, a condition, spread props, a variable used
anywhere else, exported or bound again under its name, `Variants` passed
around, re-exported or loaded with `import()`, an import of either package
under another name, such as a `resolve.alias` or a tsconfig path, including
one that reaches another installation of it, or a module
that imports either package but that the analysis did not read, such as one
`@vitejs/plugin-react` or `vite-plugin-svelte` compiled without it, or one
that plugin's Babel options cannot parse as the plugin receives it (after
every earlier transform, with the options every `api.reactBabel` hook
leaves), such as decorators that only esbuild compiles; the
build itself still succeeds) counts as more than one. Uses
that are only types (`import type`, `export type { Variants }`) are ignored.
A dependency the build bundles is followed through its imports. One it leaves
external is judged by its real path (links resolved): a package in
`node_modules` by its installed `package.json` and the files Node selects for
the subpath imported (its `exports` targets, or without `exports` its legacy
`main`, `main` with an extension, `index` file), followed through its
dependencies, peer and optional dependencies; code outside `node_modules` (a
linked workspace package too, or a selected file that is a link to code
outside `node_modules`) fails closed, and so does an `exports` field the
check cannot expand. An external package that imports
`@iterbar/react` or `@iterbar/svelte` without declaring it is not detected.

The check runs each build the app's builder requests itself, one at a time
(even when the builder requests them together), and once, even when the app's
config sets `build.watch`. It then reads Vite's final output: that of each of
its builds, that of each build that a plugin of one of them starts and waits for
(SvelteKit's client build, which loads `iterbar()` from the app's Vite config
file), and that of each worker any of them bundles. Each output counts the
usages that the Iterbar analysis found in the build that made it. An output no
analysis read fails the check, naming the build, unless it bundles no Iterbar
package and imports none. This covers a build the check runs that leaves out the
plugin, or whose `applyToEnvironment` excludes it. A worker is analysed only with `iterbar()` in
`worker.plugins`. Without it, a worker that uses an Iterbar package fails the
check. So does a worker the check cannot match to its output, such as one whose
options a plugin replaced during the build. A failed build fails the check,
and the usages of the builds that finished stay in the report. A build a
plugin starts that is still running when the build that started it returns
fails the check. One that starts later, and any other Vite build in the same
process, is not the check's: it warns as any build does.

The check does not cover a build a plugin starts with a plugin list of its own
that leaves out `iterbar()` (such as SvelteKit's service worker build, which
renders no UI), or one that leaves it out through `applyToEnvironment`. It also
misses a few cases that need a plugin to interfere with the build: one that
edits the live plugin list, restores a Rollup cache, adds files after the
Iterbar plugin read the bundle, or removes the check's worker probe from a
worker whose file names are unhashed or encoded. None of these lets a leftover
through in a default Vite app with `@vitejs/plugin-react` or in stock
SvelteKit. `iterbar check` runs one check in its own process. `--root` (the app's directory, where Vite finds its config,
whose own `root` applies), `--config` and `--mode` choose the app, its Vite
config and the mode. A plain `vite build --watch` warns about a slot again
each time it goes back to more than one variant. Programs can call `runCheck()` from `@iterbar/vite/check`.

## Dev controls in production builds

In `vite build` the plugin resolves every import of `@iterbar/controls` to the
package's production module: the same exports, with no registry.
`registerDevControl` registers nothing and returns an unregister function that
does nothing, so the bundler drops a handler written inline in the call with
the call (one kept elsewhere never runs but can stay as unused code). The
plugin does the same in workers, and keeps the package bundled in server
builds. Other bundlers reach the same module through the package's
`production` export condition. `vite dev` keeps the real registry.

`iterbar check` also reads every output file of the builds it covers (chunks,
assets and source maps) and fails, naming the file and its build, while any of
them contains the registry's fixed marker string, as it does when a module
reaches the registry by a path that bypasses the package name (a file path into
the package's `dist`, a `resolve.alias`), or while a chunk imports the package
at runtime (listed in `build.rollupOptions.external`). A file it cannot read
fails too.

## Full reloads

When Vite asks for a full page reload while a comment is open in the bar, a draft waits in its tray or a comment is
being sent, the plugin holds the reload and the bar shows **Update ready, reload**; the page reloads when you click it.
Hot updates are not held. Holding is best effort: a reload that has already begun, and the one Vite makes after the dev
server restarts, still happen. A held reload also
skips the page's own `vite:beforeFullReload` listeners registered after the bar mounted, and a rejected promise from one
registered before it shows up as an unhandled rejection.

## The daemon

On the first page load, the plugin finds the project's daemon:

1. A daemon this process already runs for the project.
2. The daemon that `.iterbar/daemon.json` describes, if the file names the
   same project root (its real path) and the daemon answers with that
   file's token. A `daemon.json` copied from another checkout, or left by a
   daemon that died, is never used.
3. Otherwise the plugin starts a daemon inside the dev server's process. It
   stops when the last dev server in the process that uses it closes (Vite
   closes on `SIGTERM`), and when the process gets Ctrl+C (`SIGINT`) or
   `SIGHUP`: the plugin shuts the daemon down first, then lets the signal
   end the process unless something else handles it. A daemon the plugin
   found already running is left running. If the process is killed
   outright, the next start replaces the `daemon.json` and store lock it
   left behind.

If another process holds the store lock but no daemon answers for it, the
plugin waits up to 5 seconds for one to appear, then the bar runs without
feedback and the dev server logs why.

The plugin then registers the dev server's origins with the daemon: every
URL Vite prints (each loopback one also as `localhost`, `127.0.0.1` and
`[::1]`), `server.origin`, and the `origins` option. It repeats this on
every page load, which also notices a daemon that stopped or restarted and
moves to the current one. A daemon that answers too slowly or with a server
error is kept, with its token, and the page load gets a `503`: only a
daemon that has shut down, or one that nothing answers for, is replaced.

The bar gets the daemon's URL and token from `GET <base>__iterbar/config` on
the dev server. Only the dev server's own pages can read it: the request
must be same-origin (`Sec-Fetch-Site`, and `Origin` when sent), and its
host must be one of the registered origins, so a page from another site,
or one that reaches the dev server under a rebound host name, gets a `403`
and no token. The token never goes into the HTML or a cached module. The
host is read from `Host`, or from `:authority` on an HTTPS dev server, which
browsers reach over HTTP/2.

The dev server never serves a `.iterbar/` store, which holds `daemon.json`
with the token and the feedback: every request with a `.iterbar` path
segment (in any case, encoded or not, with trailing dots or spaces or as
its Windows short name, under `base`, `/@fs/`, `/@id/` or the public
directory) gets a `404` before Vite's own middleware sees it. The plugin
also adds `**/.iterbar/**` to `server.fs.deny`, next to Vite's defaults or
the list the config sets.

The store guards against crashes and other Iterbar processes: each new item is
written in a private folder and renamed into place, so readers never see a part
of one. It does not guard against another process of the same user that
replaces `.iterbar/feedback` within microseconds of a write: such a process can
already edit the project itself. Closing that window would take rename calls
Node does not offer (no-replace renames relative to a folder handle).

Behind a proxy or tunnel that ends TLS and forwards plain HTTP with the
original host, add its `https` origin to `origins` (and the host to
`server.allowedHosts`): a request for that host is accepted as that origin.

## Options

- `evidence`: set to `true` to capture console, error, network, and WebSocket
  evidence for feedback. The bar starts no collectors by default.
- `projectRoot`: the project whose `.iterbar/` store the daemon serves,
  relative to Vite's root (default: Vite's root). Use the directory your
  coding agent runs `iterbar mcp` in, so both reach the same daemon. Source
  locations are relative to it too.
- `origins`: more origins the pages are opened from, such as a tunnel or a
  forwarded port (`["https://my-tunnel.example"]`). Each must be an origin,
  with no path.
- `controls`: the project's dev controls config, served to the page with the
  bar (see below).

## Dev controls config

Dev controls are registered in the page's code with `@iterbar/controls`. The
plugin's `controls` option holds only what belongs to the project: presets
(named scenarios), the order of control groups, and a shortcut for the Dev
sheet. It defines no controls and holds no handlers.

```ts
iterbar({
  controls: {
    presets: [
      {
        id: "guest-offline",
        label: "Guest, offline",
        steps: [
          { control: "session.role", input: "guest" },
          { control: "network.offline", input: true },
          { control: "inbox.add-urgent" },
        ],
      },
    ],
    groups: ["Session", "Inbox"],
    shortcut: "Mod+Shift+D",
  },
});
```

- `presets`: each has an `id` (the control id format), a `label` and 1 to 50
  `steps`. A step names a `control` and may give the run's `input` (JSON). At
  most 100 presets.
- `groups`: groups listed first, in this order; the others follow in the order
  their controls were registered.
- `shortcut`: one or more modifiers (`Mod`, `Ctrl`, `Alt`, `Shift`, `Meta`;
  `Mod` is Cmd on macOS and Ctrl elsewhere), at least one of them other than
  `Shift`, and one key, joined by `+`. The key is a letter (A to Z), a digit,
  an ASCII punctuation character, F1 to F12, or one of `Escape`, `Enter`,
  `Space`, `Tab`, `Backspace`, `Delete`, `Insert`, `Home`, `End`, `PageUp`,
  `PageDown` and the arrow keys (`ArrowUp` ...).

Each HTML page loads the config first in its `<head>`, so it is set before the
app's entry runs. Apps that render their own HTML (SvelteKit) get it through
`@iterbar/vite/client`, ahead of the bar.

The plugin checks the option when it is created and throws on an unknown key,
a step without `control`, input that is not JSON, or a shortcut that is not a
key combination. A preset that names a control the page has not registered
fails when it runs, at that step.

## Tests

- `pnpm test`: the plugin against real Vite dev servers, builds and daemons
  on temporary projects; `src/source/source.test.ts` checks each stamp
  against the TypeScript and Svelte source maps.
- The example apps' Playwright tests live in `products/iterbar/examples/e2e`.
