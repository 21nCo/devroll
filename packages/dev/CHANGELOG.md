# Changelog

`@devroll/dev` and, below it, the `@devfn/*` packages it replaces.

## @devroll/dev, unreleased

### Fixed

- Port 443 on macOS: `attach()` and `devroll dev forward-443 check` look at every listener that `netstat` or `lsof` reports. A program that listens on port 443 beyond this computer is named even when only `lsof` sees it.
- Remote preview starts and reconnects report occupied proxy ports, including port 8445 on macOS, before activating the preview.
- Recovering a remote preview after losing its checkout removes the stopped helper's route and preserves routes from a restored checkout running locally.
- The startup cancellation tests stop their helper processes when an assertion fails.

## @devroll/dev 0.2.1

### Fixed

- The log of the local proxy no longer holds headers, paths or queries of requests to your apps, and it no longer grows without limit. While the watching of the proxy is switched off, it is shortened only when the proxy starts. A request that the proxy's own admin endpoint refuses can leave the origin or the path it named. A proxy that an earlier release started keeps its old log, and can go on writing to it the old way, until this release starts the proxy; then that log is deleted. `devroll dev proxy restart` does this at once while an app is in use through the proxy.
- A failed start of the local proxy says why.

## @devroll/dev 0.2.0

### Added

- `attach()` returns `settingsAccess`: `"owner"` when the running proxy takes its settings only through a socket file with this user's permissions, `"open"` in every other case.
- The fallback answer of `attach({ plainNames })` has `code`, the code of the error behind `reason`, such as `DEVFN_LOCAL_NAME_HELD`.
- `devroll dev proxy restart` starts the shared proxy again with the same routes and ports. On macOS and Linux it changes a proxy that an earlier release started over to the socket file; Windows keeps the TCP admin port.
- On macOS and Linux, `devroll doctor` reports a running proxy from an earlier release as `DEVFN_PROXY_SETTINGS_PORT` (info).

### Changed

- Proxy settings through a socket file: on macOS and Linux, Caddy takes its settings through `caddy/admin.sock` in the state directory and opens no TCP admin port. Windows is unchanged.
- A proxy that an earlier release started keeps its admin port and keeps serving until `devroll dev proxy restart` or its next start.
- `DEVFN_PROXY_ADMIN_PORT` opens no port on macOS and Linux any more. It only names the admin port of a proxy that an earlier release started. On Windows it keeps its meaning.
- Another program on port 2019 no longer keeps the proxy from starting on macOS and Linux, nor keeps the ports of a proxy that has ended reserved.
- Activating routes replaces the supervisor of an earlier release and leaves its Caddy running. The supervisor stays when the activation comes from a shell in which Caddy would use another certificate authority.
- The shared proxy has protocol 2 when it uses the socket file. `@devroll/dev` 0.1.x and `@devfn/proxy` 0.3.0 leave such a proxy and its routes alone: `attach` with `plainNames` gives the address with the app's own port, everything else that needs a local name fails with `DEVFN_PROXY_PROTOCOL_UNSUPPORTED`; `@devfn/proxy` 0.2.x fails with `DEVFN_PROXY_RELOAD_FAILED`. Update projects that use them beside this release.
- Activating routes removes group and other write permission from the state directory.

### Fixed

- Port 443 on macOS: when `netstat` lists nothing, as it can on macOS 27 for a program started by Node, `attach()` and `devroll dev forward-443 check` no longer treat the forward as broken. The address has no port when the program that answers on port 443 proves with its certificate that it is Devroll's proxy; the unread list is a note (`notes`). When it does not prove that, the address keeps its port and the reason says so, without asking to install the forward again.

## DevFn releases

These entries cover the `@devfn/*` packages, which were released together. A package that is not listed under a release did not change.

## @devfn/testing 0.1.2

Only `@devfn/testing` changed. It now depends on the packages of DevFn 0.3.0.

### Changed

- The networking qualification checks expect DevFn 0.3.0: a second `up` returns the running lifecycle, `status` and `down` use their new exit codes, and an interrupted start is recovered with `restart` (DEV-24).
- A qualification run also stops the proxy supervisor it started (DEV-115).

## 0.3.0

`@devfn/cli`, `@devfn/core` and `@devfn/proxy` 0.3.0, `@devfn/ports` 0.2.4, `@devfn/processes` 0.1.5 and `@devfn/compose` 0.1.5 (dependency versions only).

Scripts that check exit codes or error codes, and code that calls `@devfn/core` directly, need the steps in [Repeated startup, shutdown and exit codes](cli/MIGRATION.md#repeated-startup-shutdown-and-exit-codes).

### Added

- `devfn attach <name> --port <port>`, and `attach` from `@devfn/proxy/attach` for apps that bundle DevFn, give a running app the address `https://<name>.localhost` and return the URL to open. The address has a port until port 443 is set up (DEV-135).
- `devfn setup` asks once for what addresses without a port need. Apps that bundle DevFn call `ensurePlainNames` with `interactive: true` and pass its result to `attach` as `plainNames`; without the setup, `attach` then returns an address with the app's own port (DEV-136).
- Apps that bundle different DevFn versions share one local proxy when their versions and port settings are compatible (DEV-136).

### Changed

- `up` on a healthy, unchanged runtime succeeds with `alreadyRunning: true` instead of failing with `DEVFN_ALREADY_RUNNING`. `up --rerun-task` on a ready runtime still fails that way; use `restart --rerun-task` (DEV-24).
- `up` refuses a changed or unhealthy runtime with `DEVFN_RUNTIME_DRIFT` or `DEVFN_RUNTIME_NOT_READY` instead of replacing it. Use `devfn restart`, or `replace: true` in `@devfn/core` (DEV-24).
- `down` succeeds with `alreadyStopped: true` when nothing runs and nothing is left to clean up (DEV-24).
- `status` exits 2 for a degraded or failed runtime and 3 while it is planning, starting or stopping. `up`, `restart` and `down` exit 2 when they end degraded (DEV-24).
- `logs <name>` fails with `DEVFN_LOG_SOURCE_NOT_FOUND` for a name the started runtime does not have (DEV-24).

### Fixed

- A route health check that runs out of time reports the route's last answer, such as a 404, instead of "No response within 1 ms." (DEV-174).
- The proxy supervisor is replaced while it stops, and its recorded stop stays final (DEV-132).
- `devfn status` says why a proxy supervisor that crashed or vanished is gone (#881).
- Process groups that a stopped app leaves behind are reported (DEV-63).
