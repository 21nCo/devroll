# @designplane/cli

The Designplane command line: the local daemon that serves the canvas and runs your coding agent, the MCP server
that gives an agent the frame and thread tools, and the commands that create and set up projects. The package also
carries the `designplane` agent skill and the project templates.

Run it through Designplane's front door, the [`designplane`](../bare/README.md) package, whose `designplane` command
runs this CLI at the same version, or install it in the project:

```bash
npx designplane new my-site      # a new project in ~/Designplane/my-site
npx designplane init             # set an existing Vite project up
npx designplane dev              # the daemon, and the dev server when none is running
npx designplane mcp              # the MCP server (what init registers, as "npx -y designplane mcp")
npx designplane check            # in CI: fails while a design decision is still open
npx designplane projects         # every project on this machine, and the canvas address of each that runs

npm install --save-dev @designplane/cli
```

The [product README](../bare/README.md) describes frames, the chat, every command and tool, and the safety model.

## Commands

```text
designplane dev [--no-server] [--port <port>] [--open]
designplane new <name> [--dir <directory>] [--react]
designplane init [--dry-run]
designplane mcp
designplane check
designplane projects
designplane agents [--file <path>]
designplane frames
designplane screenshot <id> [--widths <list>] [--variant <slot:variant>] [--out <directory>] [--no-full-page]
designplane promote <id> <to> [--overwrite]
designplane tool <name> [options]
```

Every command takes `--project <directory>` and `--json`. Exit codes: 0, 1 for a failure, 2 for a usage error.
`designplane tool --help` lists one command per MCP tool, generated from the same registry the MCP server uses, so
the two never differ.

## Projects

Each project has its own daemon, on its own port, with its own canvas. `dev`, `new`, `init` and the Vite plugin add
the project to a per-user list, `~/.config/devroll/designplane-projects.json` (mode 0600; the environment variable
`DESIGNPLANE_PROJECTS_FILE` names another file). `designplane projects` prints the list with whether each project
runs; a project whose folder is gone drops off it. Every canvas shows the same list: the project name in the top bar
switches to another running project, and "All projects" starts a stopped one (`designplane dev` for its folder, as
its own process, with its log in `.designplane/logs/designplane-dev.log`) or takes one off the list without touching
its files. A project started there can be stopped there too, until the canvas that started it is restarted: that
canvas asks the project's own daemon to shut down and, if that fails, signals the process it started. A project
started any other way has no "Stop": stop it in its terminal. A project counts as running when its `.designplane/daemon.json` names a live process whose port accepts a
connection. The list holds folders, names, times and ports; tokens are never written to it. To open another
project, a canvas reads the address in that project's `.designplane/open.html`, which works once.

## Other agents

The chat runs Claude Code and Codex, and any other agent CLI you have an adapter for. Name the adapters in
`~/.config/devroll/adapters.json` (`{ "adapters": ["a-package-installed-in-that-folder", "/an/absolute/file.mjs"] }`)
and restart `designplane dev`; `designplane agents` lists what is loaded and why an entry was skipped. An adapter is
code that runs inside the daemon with your rights, so the file is read only when it, its folder and each module
belong to you and nobody else can write them, and nothing in a project or a request can add one. The format, the
rules and how to write an adapter are in `@devroll/iteration`'s README, under "Agents and adapters".

## The daemon from code

The Vite plugin starts the daemon in the dev server's process through this entry:

```ts
import { startDesignplaneDaemon } from "@designplane/cli/daemon";

const daemon = await startDesignplaneDaemon({ projectRoot: process.cwd() });
console.log(daemon.url);          // http://127.0.0.1:<port>; a person opens .designplane/open.html
await daemon.close();
```

It listens on `127.0.0.1` only and writes its port and token to `.designplane/daemon.json`. Starting a second daemon
for the same project fails with code `EEXIST`. The HTTP routes are `designplaneEndpoints` of `@designplane/core`,
with the shared thread and agent routes under `/iteration` and one WebSocket event stream at `/events`.

## Screenshots

Screenshots are optional. They use headless Chromium through `playwright-core`, an optional dependency:

```bash
npx playwright-core install chromium
```

Without it, `screenshot_frame` and `designplane screenshot` answer with that command instead of an image.

MIT licensed.
