---
title: Ports and localhost routes
description: Allocate per-worktree ports and publish concrete local URLs.
---

`@devroll/dev/ports` uses machine-local locking and worktree identity to allocate and reconcile exact, preferred, ranged, ephemeral, and contiguous-block ports. `exact: true` fails closed on collision. Public port exposure needs an explicit manifest choice and `--allow-public` on each start. Inspect allocations with `npx devroll dev ports` and the full machine registry with `npx devroll dev ports report`.

`@devroll/dev/proxy` manages one lock-protected Caddy route registry with concrete hostnames and loopback targets. It validates generated configuration before reload, returns 404 for unknown hosts, and changes only the Caddy it started. On macOS and Linux that Caddy takes its settings through a socket file and opens no TCP admin port. Caddy listens on loopback only: ports 8080 and 8443 on macOS, which appear in published URLs, and 80 and 443 on Linux, which need `net.ipv4.ip_unprivileged_port_start` at or below 80 or `cap_net_bind_service` on the Caddy binary. A service already leasing a listener port must move to another port before a proxy route is activated.

Hostname templates accept `{project}` and `{instance}` and resolve to `.localhost` by default. Other development domains need explicit machine registration with `npx devroll dev domains register dev.example.test --tls internal`; the domain must already resolve only to loopback, and registering it never edits DNS, hosts files, or trust stores. A registered route gets `<host>-<worktree>-<suffix>.<domain>` per worktree, plus `<host>.<domain>` for the primary worktree, and can match a path prefix or exact path, optionally stripping the prefix. Internal TLS uses Caddy's local CA, which clients must trust explicitly; certificate TLS uses PEM files whose DNS subject alternative names cover every generated hostname.

Devroll returns HTTP URLs only for explicit hostname routes or ports named by HTTP health checks. A database or arbitrary TCP listener remains a transport allocation rather than an invented HTTP URL. The [configuration reference](/docs/reference/configuration) covers port and hostname fields, while [ports](/docs/reference/ports) and [proxy](/docs/reference/proxy) document package behavior.

## Plain `https://<name>.localhost` on macOS

macOS lets an unprivileged program bind port 443 only on all addresses, not on `127.0.0.1` alone, so Devroll's Caddy stays on its unprivileged HTTPS port (8443 unless `DEVFN_PROXY_HTTPS_PORT` says otherwise) and listens on loopback only. On macOS it also serves the same local HTTPS sites on a dedicated forward target port, 8445, which nothing connects to directly. `devroll dev forward-443` adds a packet-filter redirect from loopback port 443 to port 8445, so `https://<name>.localhost` with no port reaches it, and the HTTPS port itself is left alone. Port 8445 is reserved: the proxy port settings cannot use it. While the forward is installed, Devroll prints plain URLs without the port, and its own route checks, certificate inspection and OAuth relay origins use port 443.

**Direct connections to the redirect target port hang on macOS.** While the forward is installed, a direct TCP connection to its target port times out, while 443 and other ports work. That is why the target is a dedicated port (8445) used by nothing else: Devroll's HTTPS port (8443 by default) stays directly usable. A forward installed by an earlier Devroll release targets the HTTPS port itself; Devroll still detects it and uses the 443 address for its own checks and URLs, but you should run `install` again to move it to the dedicated port. `packages/dev/scripts/cli/diagnose-forward-443.sh` is a read-only script someone with root can run to capture the packet-level cause. Devroll only reads the world-readable anchor file `/etc/pf.anchors/com.superfunctions.devfn` to know the forward is installed (override the path with `DEVFN_FORWARD_ANCHOR_FILE`); it cannot see whether pf currently enforces it. Start the forward before the preview, or restart the preview, so Caddy binds port 8445.

```bash
npx devroll dev forward-443 install    # one sudo step: type your administrator password once
npx devroll dev forward-443 check      # https://rhombus.localhost answers; also lists what listens on port 443, see below
npx devroll dev forward-443 undo       # one sudo step: removes everything install created
npx devroll dev forward-443 install --dry-run   # prints the exact privileged script without running anything
```

`install` runs as your normal user and makes one `sudo` call that runs a generated `/bin/sh` script. That script:

1. Refuses to continue, changing nothing, unless the running pf ruleset already evaluates `com.apple/*` anchors, as the macOS default does, and pf does not skip `lo0`.
2. Validates the rules with `pfctl -n`, then writes them to `/etc/pf.anchors/com.superfunctions.devfn`. The anchor `com.apple/com.superfunctions.devfn` holds only `rdr on lo0 ... to 127.0.0.1 port 443 -> 127.0.0.1 port 8445` (translation only, so your existing filter rules still apply), plus the same rule for `::1` when Devroll listens on `::1` (`--ipv6` or `--no-ipv6` override the detection).
3. Writes `/Library/PrivilegedHelperTools/com.superfunctions.devfn-pf-load`, which enables pf by reference (`pfctl -E`, keeping the returned token in `/var/db/com.superfunctions.devfn.pf-token`) and loads only that anchor with `pfctl -a`.
4. Writes `/Library/LaunchDaemons/com.superfunctions.devfn.pf.plist`, a boot-time job that only runs that loader, and starts it with `launchctl bootstrap`.
5. Waits for the anchor to show the redirect, compares the main ruleset (`pfctl -sn` and `pfctl -sr`) before and after, and rolls everything back if any step fails, the anchor does not load or the main ruleset changed.

The target port is fixed at 8445. If a Devroll release changes it, run `install` again. `/etc/pf.conf` is never edited or replaced, and no other rule is flushed or disabled. Nothing secret is read, printed or stored.

`check` needs no privileges. It makes a TLS handshake and an HTTPS request to `https://rhombus.localhost` (or `--check-host <name>`, which must be a name served by a running preview) through `127.0.0.1:443`, and lists every TCP listener on port 443 on the machine with `netstat -an -p tcp` (`lsof` only names the processes it can see), failing on any listener that is not on `127.0.0.1` or `::1`. The redirect is a packet-filter rule, so no listener on 443 is expected; a process listening directly on loopback 443 makes the result inconclusive and also fails the check. When `netstat` gives no complete list, as it can on macOS 27, the program that answers on port 443 must instead show, on the connection it answers, a certificate for the name from the local authority of your user's Caddy; `check` then passes and says in a note that the list could not be read, and otherwise it fails. Node does not use the system keychain, so `check` reports an untrusted Devroll certificate as information; `curl` and browsers use the keychain.

`undo` makes one `sudo` call that removes the LaunchDaemon, flushes only the `com.apple/com.superfunctions.devfn` anchor (`pfctl -a ... -F nat` and `-F rules`), releases the recorded pf token, and deletes the files `install` created. It stops with an error, keeping the files and token, if the job is still loaded or the anchor still holds rules, so it can be run again. It is safe to run twice. `devroll dev forward-443 print` shows the rules without any privileges. The command supports macOS only; Linux needs no forward.

## Setting up plain names (`devroll dev setup`)

`https://<name>.localhost` without a port needs a few things that Devroll does only after you agree. `npx devroll dev setup` lists the missing ones, asks once, and does them:

- **Caddy.** When no `caddy` is on `PATH`, it downloads one pinned release from Caddy's GitHub releases into `~/.local/share/devfn/caddy/<version>/` (under `$XDG_DATA_HOME` when set). The archive and the binary must match the sha256 values in the package; otherwise nothing is installed.
- **Port 443.** On macOS, the `forward-443` redirect above. On Linux, unless `net.ipv4.ip_unprivileged_port_start` is 80 or lower, `cap_net_bind_service` on Devroll's own downloaded Caddy, never on one your system installed.
- **Trust in Caddy's local certificate authority.** On macOS in your login keychain, for websites only. On Linux in the system store and in the certificate databases of Chrome and Firefox, which needs `certutil` (`libnss3-tools` or `nss-tools`). The authority's private key stays in Caddy's data directory in your home, readable by your user only; whoever can read it can issue certificates this computer trusts.

The steps that need administrator rights share one `sudo` call. `npx devroll dev setup --dry-run` prints that script and changes nothing. A declined or failed setup is remembered and not asked again until you run `setup`. To undo it, run `devroll dev forward-443 undo` on macOS, remove the `Caddy Local Authority` certificate from your login keychain (on Linux, `devfn-local-ca-<uid>.crt` from the system store and `Devroll local CA` from the browser databases), and delete `~/.local/share/devfn`.

Windows is not supported yet.

## Attaching a plain `.localhost` name without a manifest (`devroll dev attach`)

Apps started from their own command (without a development manifest or `devroll up`) can claim a single-label `<name>.localhost` route for a loopback port while the process runs, via the CLI or the `@devroll/dev/proxy/attach` Node API:

```bash
npx devroll dev attach diffpanel --port 7377                  # holds the name until Ctrl-C
npx devroll dev attach diffpanel --port 7377 -- node app.js   # holds while app.js runs, exits with its status
npx devroll dev attach diffpanel --port 7377 --tls none       # plain http://diffpanel.localhost:<httpPort>
```

```ts
import { attach } from "@devroll/dev/proxy/attach";

const handle = await attach({ name: "diffpanel", port: 7377 });
console.log(handle.url); // https://diffpanel.localhost when forward-443 is active, else :8443
console.log(handle.settingsAccess); // "owner" when Devroll has checked that only your user can change the proxy's settings, else "open"
// ...
await handle.release();
```

An app that bundles `@devroll/dev/proxy` can offer the setup itself on its first run:

```ts
import { attach, ensurePlainNames } from "@devroll/dev/proxy/attach";

const plainNames = await ensurePlainNames({ app: "diffpanel", interactive: true });
const handle = await attach({ name: "diffpanel", port: 7377, plainNames });
console.log(handle.url); // https://diffpanel.localhost, or http://diffpanel.localhost:7377
if (handle.reason) console.error(handle.reason); // why it has a port, and how to change that
```

With `plainNames`, `attach` throws only for invalid options or when it is cancelled; anything else that goes wrong gives the address with the app's own port. The user is asked at most once, only in a terminal, and never by an app that does not pass `interactive: true`. Apps that bundle different Devroll versions share one Caddy; a version that cannot share the running one leaves it alone and uses the address with a port.

- **Stopping a wrapped command.** When stdin, stdout or stderr is a terminal, Ctrl-C reaches the command directly and Devroll does not send it again. To stop it from a script or another terminal, send `SIGTERM` to the `devfn` process, which passes it to the command at once; on a terminal, a `SIGINT` sent only to `devfn` is not passed on, and a `SIGHUP` is passed on only if the command is still running after 5 seconds, because closing the terminal normally reaches it directly too; a `SIGTERM` sent before then replaces it, and a `SIGHUP` after a `SIGTERM` is not passed on. If all three streams are redirected, Devroll passes `SIGINT`, `SIGTERM` and `SIGHUP` on at once, so a command run in the foreground can receive Ctrl-C twice. Devroll signals only the command it started: a launcher that does not pass signals on, such as some `sh -c` commands, can leave its own child running, so use `exec` in it or run the program directly.
- **Scope and validation.** Names must be a single lowercase DNS label under `.localhost` (1-63 characters, no dots, no uppercase, no registered domains). Targets must be literal loopback addresses (`127.0.0.1` or `::1`); public addresses are refused before any state is written.
- **Shared claim store and conflicts.** Attach uses the same `local-names.json` store and supervised Caddy as `devroll up --name`. If another live attach or `devroll up --name` lifecycle holds the name, attach fails with `DEVFN_LOCAL_NAME_HELD` naming the holder.
- **Proxy settings.** `settingsAccess` is `"owner"` when the running proxy takes its settings only through a socket file with your user's permissions, and `"open"` in every other case. A proxy that an earlier release started gives `"open"` until you run `npx devroll dev proxy restart`, which starts it again with the same routes. The [proxy reference](/docs/reference/proxy) has the details.
- **No privilege changes.** Without `ensurePlainNames`, attach never asks for `sudo` or modifies system settings. It reports whether `forward-443` is installed and prints the port-less `https://<name>.localhost` URL only when `forward-443 check` passes (or Caddy already listens on 443); otherwise it returns `https://<name>.localhost:<httpsPort>`.
- **Crash recovery and inspection.** Each attach claim records the holder's PID and process birth signature, so a process killed with `SIGKILL` or a reused PID with a different start identity is treated as dead and reclaimed by the next `attach`, `up`, `down`, `devroll dev ports gc`, or `devroll doctor`. `devroll ps`, `devroll dev url`, and `devroll doctor` list active attached names with their holder PID.
