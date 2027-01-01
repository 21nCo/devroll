# designplane

Designplane is a canvas of live frames for a web project, with a chat that drives your local coding agent. A frame
is a real component file in your repository, rendered by your own dev server, so every tile on the canvas uses your
components, styles and tokens. You look at screens side by side at phone, tablet and desktop widths, point at an
element and say what should change; Claude Code or Codex, running on your machine under your own account, edits the
file and the tile updates by hot reload. When a frame is right, you promote it into the app. Nothing is exported or
translated: the design is the code.

```bash
npx designplane new my-site
```

Requires Node.js 22.13 or newer, and Claude Code or Codex installed and signed in for the chat.

## Quick start

A new project:

```bash
npx designplane new my-site      # creates ~/Designplane/my-site (Vite, Svelte 5, Tailwind 4); --react for React
cd ~/Designplane/my-site
npm install
npx designplane dev              # starts the dev server and prints the canvas address
```

An existing Vite project (Svelte, SvelteKit or React):

```bash
npm install --save-dev designplane @designplane/cli @designplane/vite
npx designplane init             # --dry-run prints what it would change
npm run dev                      # the plugin starts Designplane and prints the canvas address
```

`init` adds the `designplane()` plugin to your Vite config (or prints the edit when it does not recognise the
config), creates the frames directory with a sample frame, ignores `.designplane/`, registers the MCP server for
Claude Code in `.mcp.json`, installs the agent skill in `.claude/skills`, and prints the one command that registers
the server with Codex. In a SvelteKit project it also imports `@designplane/vite/client` in `src/hooks.client.ts`,
so real routes can be shown as tiles.

## Frames

A frame is one file:

```text
src/design/<screen>/<name>.frame.svelte     (or .frame.tsx)
```

- The frame's id is `<screen>/<name>`, for example `landing/hero`. Names are lower case with hyphens.
- A screen is a folder and groups the frames of one page or flow. A file directly in `src/design` has screen `_`.
- The default export is the component. It takes no props and brings its own sample data.
- Frames are presentational: no `$app/*` imports, no `load` data, no server code.
- Each screen also has a "Whole screen" row on the canvas: all of its frames on one page, top to bottom, at
  `/__designplane/screen/<screen>` on the dev server. The page order is the layout's frame order for the screen;
  change it with "Move up" and "Move down" in a frame's header, or with the `set_layout` tool.
- A new file appears on the canvas by itself. `src/design/designplane.json` keeps the order of screens and frames,
  the widths and the route tiles (real pages of the app shown beside frames). It is safe to delete.

To compare alternatives in one frame, use Iterbar's `Variants` component; the canvas switches between them in place:

```svelte
<Variants slot="hero" variants={{ calm: HeroCalm, bold: HeroBold }} default="calm" />
```

`designplane.config.ts` at the project root is optional:

```ts
export default {
  framesDirectory: "src/design",
  setup: ["src/app.css"],          // imported before every frame
  widths: [390, 768, 1440],
  devCommand: ["npm", "run", "dev"],
};
```

## Brands and their places

A plugin adds places: pages in which a project's pictures are shown as other apps show them. The plugin interface is
experimental. Only a person can add a plugin or switch one on, with `designplane plugin add <folder>` in a terminal; see
"Plugins" in the README of `@designplane/cli`. The agent's tools have no way to do it.

While a plugin is on, the canvas shows every brand that `assets.json` in the frames directory names, in each place:

```json
{
  "brands": [
    {
      "id": "cove",
      "name": "Cove",
      "domain": "cove.example",
      "color": "#1f5f78",
      "assets": {
        "<type>": "brand/cove-one.svg",
        "<another type>": { "light": "brand/cove-light.svg", "dark": "brand/cove-dark.svg" },
        "<a third type>": { "versions": { "Calm": "brand/cove-calm.svg", "Bold": "brand/cove-bold.svg" } }
      }
    }
  ]
}
```

- `id`, `name`, `color` and `assets` are needed. `handle`, `domain`, `title`, `description`, `about`, `language`, `owner`
  and `repository` are texts that places show when they are there.
- The asset types and their sizes come from the plugin that is on: `list_frames` gives them. A file is a path from the
  project's root.
- An asset is one file, one for light and one for dark, or several versions by name. The first version is shown until you
  choose another. To keep a winner, put its file in place of `versions`.
- Links, hover effects and text selection do not work inside a place.
- "Copy a screenshot" on a place copies the whole window as a picture, with the plugin's note under it.

## Chat and agent homes

Agent chat is off by default. Set `agentChat: true` in the project’s `designplane.config.*` and restart its daemon to enable it. A project that enables chat lets scripts in the canvas use the local agent and answer its approval questions. Comments with their pins and pictures are available in either mode, and with chat off they go to the external agents listening through MCP.

The chat beside the canvas runs an agent CLI that is already installed on your machine: Claude Code or Codex. It
runs in your project folder, under the account that CLI is signed in to. Designplane holds no API keys and sends
your code nowhere itself.

An agent home is the configuration directory an agent CLI uses (its sign-in, settings and MCP servers). If you keep
several, for example one per account, add them in the canvas's agent picker and choose one per thread or as the
default. The list lives in `~/.config/devroll/agents.json`, outside every repository, and is shared with other
Devroll tools. The default home of each CLI is always offered.

Claude Code receives the Designplane tools for each session. Codex reads its MCP servers from its home, so the
picker offers to register the server there; it runs `codex mcp add designplane` in that home and nothing else.

Each agent turn that changes files is recorded as a Git checkpoint under `refs/designplane/checkpoints/`, so a turn
can be undone from the thread. This needs the project to be a Git repository. Your branches, index and commits are
not touched.

You can also drive Designplane from an agent session you started yourself: with the MCP server registered, ask the
agent to "wait for Designplane threads" and it answers what you write on the canvas.

## MCP tools

`designplane mcp` serves these over stdio. Each is also a command: `designplane tool <name>`, with dashes.

| Tool | What it does |
| --- | --- |
| `list_frames` | Frames, their URLs, the frames directory and the layout; with a plugin on also its asset types, the assets and their places |
| `list_projects` | Every Designplane project on this machine, whether it runs and its canvas address |
| `read_frame` | A frame's source and its sha256 |
| `write_frame` | Create or replace a frame; returns diagnostics and a 1440 px screenshot |
| `delete_frame` | Delete a rejected draft |
| `screenshot_frame` | Images of a frame, a whole screen (`screen:<name>`), route tile or app path at chosen widths and variants; or of a place or an asset at its own size, light or dark |
| `get_selection` | The element selected on the canvas now |
| `set_layout` | Widths, order of screens and frames (also the order of a whole-screen page), route tiles, hidden tiles |
| `promote_frame` | Move a finished frame into the app and rewrite its relative imports |
| `check` | What `designplane check` reports |
| `list_threads`, `get_thread` | Threads and their messages |
| `reply`, `set_status` | Answer in a thread and mark it |
| `claim_thread`, `release_thread` | Say which agent is working on a thread |
| `wait_for_thread` | Wait until the user writes to an agent, and get each new message once (default 300 s, at most 1800 s) |

## Commands

```text
designplane dev [--no-server] [--port <port>] [--open]
designplane new <name> [--dir <directory>] [--react]
designplane init [--dry-run]
designplane mcp
designplane check
designplane projects
designplane frames
designplane screenshot <id> [--widths 390,768,1440] [--variant <slot:variant>] [--out <directory>] [--no-full-page]
designplane promote <id> <to> [--overwrite]
designplane tool <name> [options]
```

Every command takes `--project <directory>` (default: the current directory) and `--json` for one JSON result.
Exit codes: 0, 1 for a failure, 2 for a mistake in how the command was called.

- `dev` starts the daemon, waits a moment for a dev server to register and otherwise starts the project's own
  (`devCommand`, or the `dev` script), writing its output to `.designplane/logs/`. `--no-server` never starts one.
- `check` exits with 1 while a `Variants` slot still has more than one variant, app code imports from the frames
  directory, a frame imports something that cannot work in a frame, a frame file is misnamed, or the layout file is invalid.
  While a plugin is on it also checks `assets.json` and reports missing pictures, unknown asset types and size mismatches. Run it in CI.
- `screenshot` needs headless Chromium, which is optional: `npm install -D playwright-core`, then
  `npx playwright-core install chromium`. Without it the command and the tools say so and everything else works.

## Safety model

- The daemon listens on `127.0.0.1` only, on a port chosen at start, and every request needs a token created at
  start. The token is in `.designplane/daemon.json`, readable by your user only. Without it the daemon serves only a
  bare page that says how to open the canvas.
- You open the canvas through `.designplane/open.html`, which only your user can read: that is the address
  `designplane dev` and the Vite plugin print, and `designplane dev --open` opens it. It leads to the canvas with a
  code that works once. After a restart, open the canvas again the same way.
- Browser requests are accepted only from the canvas and from the dev server origins the Vite plugin registered.
  The canvas page's content security policy lets it frame and call that dev server and nothing else.
- Every request body is validated. Paths from requests are resolved inside the project root and may not leave it
  through `..` or a symbolic link. Frames can only be written inside the frames directory, and a frame can never be
  promoted into `.designplane`, `.git` or `node_modules`.
- Agents run with their normal permission checks and sandbox. Designplane offers two presets, edit and read-only,
  and has no option that skips an agent's permission prompts or disables its sandbox.
- `.designplane/` holds local state (threads, logs, screenshots, the canvas's theme, panel width and page views, the
  daemon file). It is ignored by Git, never served by the daemon or the dev server, and left out of checkpoints.
  A theme that differs from your system's shows a moment after the canvas opens: until then the empty page has the
  system's.
- Screenshots use the Chromium that playwright-core installs, headless, never your own browser or its profile.

### On a computer that several people use

This matters only on a computer that several people use with their own accounts.

- The canvas opens only from your own account on this computer, and each start has a new key.
- After Designplane has stopped, another program on the same computer may take its address. Start Designplane again
  before you open the canvas, and open it with `designplane dev --open` or the address the start prints, not from an old
  tab or a bookmark. You then see the canvas; a page that looks different is not ours. Such a program gets no working
  key and nothing that is saved in your project.
- Something you send in the very moment of a stop may not arrive at Designplane. Send it again after the start.
- A canvas that is already open stays visible after a stop. The top bar shows a warning; full view hides the top bar,
  and the warning with it. Close the tab when others use the computer too.
- The key stays in the storage of the canvas's tab until you close the tab. After a stop it opens nothing any more.

## Limits of v0

- Vite projects only: Svelte 5, SvelteKit and React. No Next.js, Vue or other bundlers.
- One project per daemon, on one machine. There is no sharing, hosting or multi-user canvas.
- Frames take no props and show one state each; there is no data mocking beyond what a frame writes itself.
- The agents are Claude Code and Codex. Codex streams whole messages rather than text as it is written.
- No visual editing: you change a design by talking to the agent or editing the file.
- Undo covers the files an agent turn changed, not commands the agent ran with other effects.
- The packages are not released yet; `npx designplane` works from a checkout of the Devroll repository.

## Packages

- `designplane` (this package): the `designplane` command, and `import ... from "designplane"` for the contracts.
- `@designplane/cli`: the daemon, the MCP server and the commands. The `designplane` command runs it at the same
  version, fetching it on first use.
- `@designplane/vite`: the Vite plugin that serves frames from your dev server and starts the daemon with it.
- `@designplane/core`: frame, layout and API contracts, and the file operations behind the tools.

MIT licensed. Designplane lives in the [Devroll](https://github.com/21nCo/devroll) monorepo under
`products/designplane`.
