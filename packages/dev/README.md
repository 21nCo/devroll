# Devroll development environments

Devroll, formerly DevFn, starts your local app processes and Docker Compose services. Each worktree can have its own ports, state, and addresses. Devroll waits for declared readiness and records what it started so it can stop that runtime later.

## First run

Install `devroll` on Node.js 22.13.0 or newer. From the project root, run `devroll dev init` to preview the manifest, then `devroll dev init --yes` to write `devroll.config.ts`. Review it before running `devroll up --trust`. The app then runs on its own port.

For a local HTTPS name, install Caddy and run `devroll dev setup`. Then add `hostnames: { web: { target: "app" } }` to the manifest and `proxy: true` to its profile, where `app` is the port to serve. With one local route, `devroll up --name shop` serves `https://shop.localhost`. Without `--name`, the address contains a hash that identifies the worktree. Run `devroll ps` for health, `devroll logs` for output, and `devroll down` to stop the runtime.

## Run on your own machine

Register an existing SSH alias for a trusted Linux host. The alias needs a literal host and user, an existing identity file and a pinned server host key in its known-hosts file. Use a dedicated login for trusted programs because RunFn's SSH folder mode does not isolate programs under the same user. The host needs Node.js 20.19 or newer, cgroup v2, `flock`, the project's package manager, and a running systemd user manager with lingering enabled. The computer where you open the preview needs OpenSSH 8.5 or newer, Caddy and local HTTPS.

```sh
devroll dev machine register workshop --provider ssh --ssh-host workshop-example --sign-in no
devroll dev machine list
devroll up --on workshop --runtime remote-shop --name shop --trust
devroll ps --runtime remote-shop
devroll dev url --runtime remote-shop
devroll logs --runtime remote-shop
devroll down --runtime remote-shop
```

Use `--trust` after reviewing the current manifest. Add `remote: { process: "web", port: "app", install: "frozen-lockfile" }` to the desired profile and select that native process and HTTP port. Set one local root route to `tls: "internal"`. Use the same `--name` you use locally. The remote copy of `shop.localhost` opens at `https://shop-remote.localhost`. Generated names also end in `-remote.localhost`. Use a separate `--runtime` for the remote copy to keep both running in the same checkout.

To choose the whole remote name, set `name` in the profile's `remote` settings. For example, `remote: { process: "web", port: "app", install: "frozen-lockfile", name: "shop-review" }` serves `https://shop-review.localhost`. The name uses the same lowercase DNS labels as `--name`. Devroll refuses a name that overlaps a local address of the project or is held by another runtime. An app can share a domain cookie between custom addresses under a common parent, such as `shop.dev.localhost` and `preview.dev.localhost` with `Domain=dev.localhost`.

Remote starts and reconnects check the same proxy ports as local starts, including port 8445 on macOS. If another program holds a required port, Devroll stops and names the port and, when available, the program holding it. Previews that share Devroll's own proxy can start alongside each other.

Use an npm or pnpm lockfile. For pnpm, install Corepack on the remote host so the frozen install can run `corepack pnpm`. Optionally set `restartOn` to relative settings paths. Package or lockfile changes trigger a frozen install. Manifest or settings changes restart the remote process. For ordinary edits your dev server handles reloads.

The server keeps running across client disconnects. An explicit `up --on` sets a host deadline of 14 days by default, configurable at registration with `--max-life-ms`. Automatic reconnects preserve that deadline. If the host's supervisor journal becomes unreadable, RunFn retries until it can verify the latest deadline. If `devroll down` reports an unconfirmed stop, it keeps the receipt and shows the last confirmed deadline. Retry `devroll down` to confirm cleanup. The page reports when Devroll loses the connection or has yet to confirm a source update. Git-excluded files and recognised credential files stay local. Files edited on the host never sync back. Pause edits on the host during source sync to avoid races with transfer.

Choose local `devroll up` for sign-in, secrets, Docker, multiple programs, additional routes or resources. Remote preview supports one private native program and no browser credentials.

The initial source copy can contain up to 10,000 files and 64 MiB of file contents. Devroll checks these limits before allocating a machine. Each RunFn SSH transfer has a 30-second limit, so a slow link can time out even below these sizes.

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

### Proxy settings

On macOS and Linux the shared proxy takes its settings through a socket file that only your user can open (mode 0600 or stricter, in a folder with mode 0700) and opens no TCP admin port. `attach()` reports it: `settingsAccess` is `"owner"` when the running proxy does this, and `"open"` in every other case. A proxy that a release before 0.2.0 started keeps running on its port and gives `"open"`; `npx devroll dev proxy restart` starts it again with the same routes and the socket file.

`DEVFN_PROXY_HTTP_PORT` and `DEVFN_PROXY_HTTPS_PORT` choose the listener ports. `DEVFN_PROXY_ADMIN_PORT` chooses a port on Windows only; on macOS and Linux it opens nothing and only names the admin port of a proxy that an earlier release started. See the [proxy reference](docs/content/docs/reference/proxy.md).

The port, process, proxy, attach, and host program entry points do not need the optional TypeScript or CliFn peers. For SDK manifest loading, install `@clifn/core@0.15.0` or use an existing `@clifn/core@0.13.2` installation. Executable manifests also need TypeScript. The CLI supplies both peers.

- [CLI reference](docs/content/docs/reference/cli.md)
- [Migration](docs/modules/cli/MIGRATION.md)
- [Security](docs/modules/cli/SECURITY.md)
- [Networking qualification](docs/networking-qualification.md)
- [Lifecycle and compatibility contract](SPEC.md)
