# Designplane

Designplane is a canvas of live frames for a web project, with a chat that drives your local coding agent. It lives
in the [Devroll](../../README.md) monorepo under `products/designplane`. The product README, with the quick start,
the commands, the MCP tools and the safety model, is [bare/README.md](bare/README.md).

## Packages

| Package | Folder | What it is |
| --- | --- | --- |
| `designplane` | [bare](bare) | The front door: the `designplane` command and the contracts |
| `@designplane/cli` | [cli](cli) | The daemon, the MCP server and the commands |
| `@designplane/vite` | [vite](vite) | The Vite plugin that serves frames and starts the daemon |
| `@designplane/core` | [core](core) | Contracts and the file operations behind the tools |
| `@designplane/web` | [web](web) | The canvas app the daemon serves |

The agent skill is in [skills/designplane](skills/designplane/SKILL.md).
