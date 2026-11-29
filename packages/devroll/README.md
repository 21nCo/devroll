# devroll

Devroll is a family of developer tools from [21n](https://github.com/21nCo) that share one codebase. Each tool keeps
its own name, packages and docs:

| Tool | What it does | Package | Status |
| --- | --- | --- | --- |
| Diffpanel | Local-first, agent-generated code review chapters across editor surfaces | [`diffpanel`](https://www.npmjs.com/package/diffpanel) | preview |
| Iterbar | Dev-mode bar for switching design variants, annotating UI and sending feedback with runtime evidence to local coding agents | [`iterbar`](https://www.npmjs.com/package/iterbar) | preview |

The `devroll` package is the catalog of those tools, as data: each tool's id, name, summary, npm package and release
status. Use it to list or link the Devroll tools from your own docs, launcher or CLI. It does not install or run them;
each tool is installed through its own package.

## Install

```bash
npm install devroll
```

Requires Node.js 22.13 or newer.

## Usage

```ts
import { findTool, tools, type DevrollTool } from "devroll";

for (const tool of tools) console.log(tool.name, tool.packageName, tool.status);

const iterbar: DevrollTool | undefined = findTool("iterbar");
iterbar?.packageName; // "iterbar"
findTool("missing"); // undefined
```

`tools` is a frozen array of `DevrollTool` objects (`id`, `name`, `summary`, `packageName`, `status`), in a stable
order. `id` is also the tool's directory under `products/` in the repository. `status` is `"preview"` for a released
tool and `"planned"` for one that isn't on npm yet.

## Use the tools

- **Diffpanel:** `npm install diffpanel` for the review schemas and validation; see the
  [diffpanel README](https://www.npmjs.com/package/diffpanel).
- **Iterbar:** `npx iterbar init --agent claude` sets a project up; see the
  [iterbar README](https://www.npmjs.com/package/iterbar).

Source, development and release notes: [21nCo/devroll](https://github.com/21nCo/devroll).

## Packages

`devroll` is the catalog only; each tool has its own front-door package.

| Package | What it is |
| --- | --- |
| `devroll` | The catalog of Devroll tools |
| `diffpanel` | Diffpanel's core: review schemas, coverage validation and title helpers |
| `iterbar` | Iterbar's front door: the `iterbar` command and the Iterbar contracts |

## License

MIT
