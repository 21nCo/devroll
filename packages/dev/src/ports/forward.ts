import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { request, type RequestOptions } from "node:https";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import { promisify } from "node:util";

import { systemProgram } from "../config/system-programs.js";
import { isPortAvailable } from "./listeners.js";

const execFileAsync = promisify(execFile);

/** Where `devroll dev forward-443 install` writes its packet-filter anchor (macOS). */
export const FORWARD_ANCHOR_FILE = "/etc/pf.anchors/com.superfunctions.devfn";
/** Overrides the anchor file location, on any platform, for tests and unusual installs. */
export const FORWARD_ANCHOR_FILE_ENV = "DEVFN_FORWARD_ANCHOR_FILE";

/**
 * The dedicated loopback HTTPS listener that only the port 443 forward targets (macOS). DevFn's Caddy serves the
 * same local sites on it as on its own HTTPS port, so nothing ever needs to connect to it directly, and a direct
 * connection to the HTTPS port stays untouched by any packet-filter rule.
 */
export const FORWARD_TARGET_PORT = 8445;

/** The forward target listener DevFn's Caddy binds on this platform: the dedicated port on macOS, none elsewhere. */
export function forwardTargetPortFor(platform: NodeJS.Platform = process.platform): number | undefined {
  return platform === "darwin" ? FORWARD_TARGET_PORT : undefined;
}

export interface ForwardDetection {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  read?: (file: string) => string;
}

/**
 * The loopback port that the installed `forward-443` anchor redirects port 443 to, or undefined when no
 * forward is installed. This reads the world-readable anchor file only; it never runs pfctl, so it says the
 * forward is installed, not that pf currently enforces it.
 */
export function installedForwardTarget(options: ForwardDetection = {}): number | undefined {
  const override = (options.env ?? process.env)[FORWARD_ANCHOR_FILE_ENV];
  // The forward exists only on macOS, unless a test or an unusual install names the anchor file explicitly.
  if (!override && (options.platform ?? process.platform) !== "darwin") return undefined;
  const file = override || FORWARD_ANCHOR_FILE;
  let text: string;
  try { text = (options.read ?? ((path) => readFileSync(path, "utf8")))(file); }
  catch { return undefined; }
  for (const line of text.split("\n")) {
    const match = /^rdr on lo0 inet proto tcp from any to 127\.0\.0\.1 port 443 -> 127\.0\.0\.1 port ([0-9]{1,5})\s*$/.exec(line.trim());
    if (match) return Number(match[1]);
  }
  return undefined;
}

/**
 * The HTTPS port a client must use to reach DevFn's HTTPS listener. While a forward is installed, clients use 443.
 * A forward that targets the dedicated forward port reaches the same sites as the HTTPS port. An older forward that
 * targets the HTTPS listener itself makes a direct connection to that port hang on macOS, so 443 is the only way in.
 */
export function clientHttpsPort(listenerPort: number, options: ForwardDetection = {}): number {
  const target = installedForwardTarget(options);
  return target === listenerPort || target === FORWARD_TARGET_PORT ? 443 : listenerPort;
}

/** The listener ports with the HTTPS one replaced by the port clients must use. */
export function clientListenerPorts<T extends { httpsPort: number }>(ports: T, options: ForwardDetection = {}): T {
  const httpsPort = clientHttpsPort(ports.httpsPort, options);
  return httpsPort === ports.httpsPort ? ports : { ...ports, httpsPort };
}

export interface Listener { command: string; address: string; loopback: boolean }

const isLoopbackAddress = (address: string) => address === "::1" || address === "127.0.0.1" || /^127\.\d+\.\d+\.\d+$/.test(address);

/** A listener and what one program needs to find it in the list of another: the family and the address. */
interface Found { listener: Listener; key: string; socket: string }

const found = (command: string, address: string, family: string, socket = ""): Found =>
  ({ socket, listener: { command, address, loopback: isLoopbackAddress(address) }, key: `${family.endsWith("4") ? 4 : 6} ${address}` });

function netstatRows(output: string): Found[] {
  return output.split("\n").flatMap((line) => {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 6 || !fields[0].startsWith("tcp") || fields[fields.length - 1] !== "LISTEN") return [];
    const local = /^(.*)\.443$/.exec(fields[3]);
    // `tcp46` is a socket of the later family that takes both.
    return local ? [found("unknown", local[1], fields[0] === "tcp46" ? "6" : fields[0])] : [];
  });
}

function lsofRows(output: string): Found[] {
  return output.split("\n").slice(1).flatMap((line) => {
    const match = /^(\S+)\s.*?\s(IPv[46])\s+(\S+)\s.*\sTCP\s+(\S+):443\s+\(LISTEN\)\s*$/.exec(line.trim());
    return match ? [found(match[1], match[4].replace(/^\[|\]$/g, ""), match[2], match[3])] : [];
  });
}

/** Reads `netstat -an -p tcp`: every machine-wide listener on port 443, whoever owns it. Rows look like `tcp4 0 0 *.443 *.* LISTEN`. */
export const parseNetstat443 = (output: string): Listener[] => netstatRows(output).map(({ listener }) => listener);

/** Reads `lsof -nP -iTCP:443 -sTCP:LISTEN`, which names processes but shows only the caller's own without root. */
export const parseListeners443 = (output: string): Listener[] => lsofRows(output).map(({ listener }) => listener);

interface ListenerScan { listeners: Listener[]; error?: string }

/**
 * The machine-wide inventory decides; lsof names the processes it can see and adds a listener that is not in the
 * inventory. Without a readable inventory, which
 * macOS can leave empty although netstat ends well, the result has what lsof sees and says in `error` that it is not all.
 */
export async function listeners443(run: (program: "netstat" | "lsof", args: string[]) => Promise<{ stdout: string; stderr: string }> = async (program, args) =>
  await execFileAsync(systemProgram(program), args, { timeout: 10_000, maxBuffer: 16 * 1024 * 1024 })): Promise<ListenerScan> {
  let listeners: Found[] | undefined;
  let error = "";
  try {
    const { stdout, stderr } = await run("netstat", ["-an", "-p", "tcp"]);
    if (stderr.trim() === "" && /^Proto\s/m.test(stdout)) listeners = netstatRows(stdout);
    else error = `netstat ${stdout.trim() === "" ? "listed nothing" : "gave an incomplete list"}${stderr.trim() ? `: ${stderr.trim().split("\n")[0]}` : ""}`;
  } catch (failure) { error = `netstat failed: ${(failure as Error).message.split("\n")[0]}`; }
  // lsof exits 1 when it sees nothing.
  const named = await run("lsof", ["-nP", "-iTCP:443", "-sTCP:LISTEN"]).then(({ stdout }) => lsofRows(stdout), () => []);
  if (!listeners) return { listeners: named.map(({ listener }) => listener), error };
  // Two programs can listen on one address, so each row of the inventory takes the next name of its address and family.
  // Processes of one program that share a socket count once.
  const names = new Map<string, Listener[]>();
  const seen = new Set<string>();
  for (const { listener, key, socket } of named) {
    const place = `${key} ${socket} ${listener.command}`;
    if (!seen.has(place)) names.set(key, [...(names.get(key) ?? []), listener]);
    seen.add(place);
  }
  const last = new Map<string, string>();
  const rows = listeners.map(({ listener, key }) => {
    const command = names.get(key)?.shift()?.command ?? last.get(key) ?? listener.command;
    last.set(key, command);
    return { ...listener, command };
  });
  return { listeners: [...rows, ...[...names.values()].flat()] };
}

export interface ForwardProbe {
  address: string;
  ok: boolean;
  status?: number;
  trusted?: boolean;
  /**
   * With `root`: whether the program that gave this answer showed a certificate for the name that leads to that root, on
   * the same connection. Only a program that can use the authority's keys can; one that merely passes the bytes on to it
   * cannot read or change them.
   */
  proven?: boolean;
  error?: string;
}

export interface ForwardProbeOptions {
  /** Accept the TLS handshake for the host alone, which its proxy completes before anything listens on the upstream port. */
  handshakeOnly?: boolean;
  signal?: AbortSignal;
  /** The root certificate of the proxy's authority; the result then has `proven`. */
  root?: string;
  /** Defaults to 443; tests probe a listener of their own. */
  port?: number;
}

/** Destroys a probe's connection when the check is cancelled, which its error listener then reports. */
function destroyOnAbort(connection: { destroy(error?: Error): unknown; once(event: "close", listener: () => void): unknown }, signal: AbortSignal | undefined): void {
  if (!signal) return;
  const cancel = () => { connection.destroy(new Error("cancelled")); };
  if (signal.aborted) cancel();
  else {
    signal.addEventListener("abort", cancel, { once: true });
    connection.once("close", () => signal.removeEventListener("abort", cancel));
  }
}

/** TLS handshake and one HTTPS request to `host` through the given loopback address on port 443; the name is sent as SNI and Host. */
export async function probeForward(address: string, host: string, { handshakeOnly, signal, root, port = 443 }: ForwardProbeOptions = {}): Promise<ForwardProbe> {
  const handshake = await new Promise<{ trusted: boolean } | { error: string }>((resolve) => {
    const socket = tlsConnect({ host: address, port, servername: host, rejectUnauthorized: false, timeout: 8_000, ...(handshakeOnly && root !== undefined ? { ca: root } : {}) }, () => {
      const trusted = socket.authorized;
      socket.end();
      resolve({ trusted });
    });
    socket.on("error", (error) => resolve({ error: error.message }));
    socket.on("timeout", () => { socket.destroy(); resolve({ error: "timed out" }); });
    destroyOnAbort(socket, signal);
  });
  if ("error" in handshake) return { address, ok: false, error: handshake.error };
  if (handshakeOnly) return { address, ok: true, ...(root === undefined ? { trusted: handshake.trusted } : { proven: handshake.trusted }) };
  const options: RequestOptions = { host: address, port, servername: host, headers: { host }, path: "/", method: "HEAD", rejectUnauthorized: false, timeout: 8_000, agent: false, ...(root === undefined ? {} : { ca: root }) };
  return await new Promise((resolve) => {
    const req = request(options, (response) => {
      const proven = (response.socket as TLSSocket).authorized;
      response.resume();
      resolve({ address, ok: true, status: response.statusCode ?? 0, trusted: handshake.trusted, ...(root === undefined ? {} : { proven }) });
    });
    req.on("error", (error) => resolve({ address, ok: false, trusted: handshake.trusted, error: error.message }));
    req.on("timeout", () => { req.destroy(); resolve({ address, ok: false, error: "timed out" }); });
    destroyOnAbort(req, signal);
    req.end();
  });
}

export interface ForwardCheckResult {
  ok: boolean;
  host: string;
  curl: string;
  probes: ForwardProbe[];
  listeners: Listener[];
  problems: string[];
  /** What is worth knowing and does not speak against the forward. */
  notes?: string[];
  /** Why `listeners` may lack some of the machine's listeners. */
  listenersError?: string;
}

/**
 * Runs without privileges. The IPv4 probe and the listener scan decide; `::1` is reported but only the IPv4 forward is
 * required. The scan looks for another program on port 443. When it cannot list every listener, the answers replace it:
 * each address that answers must then have a `proven` one from DevFn's proxy, which takes a probe with its `root`.
 */
export async function checkForward(
  host: string,
  probe: (address: string, host: string) => Promise<ForwardProbe> = probeForward,
  scan: () => Promise<ListenerScan> = listeners443,
): Promise<ForwardCheckResult> {
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i.test(host)) {
    throw Object.assign(new Error("--check-host must be a hostname such as rhombus.localhost."), { code: "DEVFN_RUNTIME_INVALID" });
  }
  const problems: string[] = [];
  const notes: string[] = [];
  const probes = [await probe("127.0.0.1", host)];
  if (await isPortAvailable(0, "tcp", "::1")) probes.push(await probe("::1", host));
  if (!probes[0].ok) problems.push(`https://${host} did not answer through 127.0.0.1:443 (${probes[0].error?.trim() ?? "no response"}). Start a preview that serves ${host}, and check the forward is installed.`);
  const scanned = await scan();
  const wide = scanned.listeners.filter((listener) => !listener.loopback);
  if (wide.length) problems.push(`Non-loopback listener on port 443: ${wide.map((listener) => `${listener.command} on ${listener.address}`).join(", ")}.`);
  const direct = scanned.listeners.filter((listener) => listener.loopback);
  if (direct.length) problems.push(`A process listens directly on loopback port 443 (${direct.map((listener) => `${listener.command} on ${listener.address}`).join(", ")}), so a response there cannot show the forward works. The redirect itself creates no listener.`);
  if (scanned.error) {
    const unlisted = `The programs that listen on port 443 could not be listed (${scanned.error})`;
    // Nobody listens where the connection is refused.
    const answering = probes.filter((item) => item.ok || !/ECONNREFUSED/.test(item.error ?? ""));
    const unproven = probes[0].ok ? answering.filter((item) => !item.proven).map((item) => item.address) : [];
    if (unproven.length) problems.push(`Port 443 answers for https://${host}, but not provably from DevFn's proxy on ${unproven.join(" and ")}. ${unlisted}, so another program may answer there.`);
    else notes.push(probes[0].ok ? `${unlisted}. The answer on port 443 comes from DevFn's proxy: its certificate shows that.` : `${unlisted}.`);
  }
  return { ok: problems.length === 0, host, curl: `curl https://${host}`, probes, listeners: scanned.listeners, problems, ...(notes.length ? { notes } : {}), ...(scanned.error ? { listenersError: scanned.error } : {}) };
}
