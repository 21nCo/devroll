# Devroll development environments

Devroll, formerly DevFn, starts your local app processes and Docker Compose services. Each worktree can have its own ports, state, and addresses. Devroll waits for declared readiness and records what it started so it can stop that runtime later.

## First run

Install `devroll` on Node.js 22.13.0 or newer. From the project root, run `devroll dev init` to preview the manifest, then `devroll dev init --yes` to write `devroll.config.ts`. Review it before running `devroll up --trust`. The app then runs on its own port.

For a local HTTPS name, install Caddy and run `devroll dev setup`. Then add `hostnames: { web: { target: "app" } }` to the manifest and `proxy: true` to its profile, where `app` is the port to serve. With one local route, `devroll up --name shop` serves `https://shop.localhost`. Without `--name`, the address contains a hash that identifies the worktree. Run `devroll ps` for health, `devroll logs` for output, and `devroll down` to stop the runtime.

## Configuration and SDK

Devroll still reads `devfn.config.*` and preserves `.devfn/`, machine state, and `DEVFN_*` names. Trust attaches to the path and contents. Inspect and trust the file again after moving it.

Use `@devroll/dev` for the lifecycle API. Old modules are now subpaths of one package.

| Subpath | What it does |
| --- | --- |
| `/core` | Runs lifecycle operations and records receipts. |
| `/config` | Resolves, validates, and loads manifests. |
| `/host-programs` | Finds and starts installed programs such as `git`, never one from the project. Needs no Devroll state. |
| `/ports`, `/processes` | Manages port leases, process identity, and readiness. |
| `/compose` | Starts and stops selected Docker Compose services. |
| `/proxy`, `/proxy/attach` | Manages Caddy routes and holds a local name. |
| `/proxy/forward-443`, `/proxy/oauth-relay`, `/proxy/tunnel` | Supports HTTPS forwarding, an OAuth relay, and tunnel bindings. |
| `/testing`, `/testing/networking` | Provides fixtures and networking qualification. |
| `/cli` | Runs the Dev command executor for integrations. |

The port, process, proxy, attach, and host program entry points do not need the optional TypeScript or CliFn peers. For SDK manifest loading, install `@clifn/core@0.13.2`. Executable manifests also need TypeScript. The CLI supplies both peers.

- [CLI reference](docs/content/docs/reference/cli.md)
- [Migration](docs/modules/cli/MIGRATION.md)
- [Security](docs/modules/cli/SECURITY.md)
- [Networking qualification](docs/networking-qualification.md)
- [Lifecycle and compatibility contract](SPEC.md)
