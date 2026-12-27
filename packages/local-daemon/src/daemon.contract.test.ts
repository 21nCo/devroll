import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { get, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it } from "vitest";
import { sendEmpty, startLocalDaemon, type LocalDaemonInfo, type RunningLocalDaemon, type StartLocalDaemonOptions } from "./index.js";

let directory: string;
let file: string;
let lockPath: string;
const running: RunningLocalDaemon<LocalDaemonInfo>[] = [];
const runChild = promisify(execFile);

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "devroll-daemon-contract-"));
  file = join(directory, "daemon.json");
  lockPath = join(directory, "daemon.lock");
});

afterEach(async () => {
  try {
    await Promise.all(running.splice(0).map((daemon) => daemon.close()));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

class ContractDaemonOptions implements StartLocalDaemonOptions<"check", LocalDaemonInfo> {
  readonly name = "contract";
  readonly dataDirectory = directory;
  readonly authorizationPrefix = "Bearer ";
  readonly routes: StartLocalDaemonOptions<"check", LocalDaemonInfo>["routes"] = {
    match: (method, pathname) => method === "GET" && pathname === "/check"
      ? { kind: "found", name: "check", params: {} }
      : { kind: "not_found" },
    handle: (_route, { response, headers }) => sendEmpty(response, 204, headers),
  };

  constructor(readonly describe: (info: LocalDaemonInfo) => LocalDaemonInfo) {}

  // A prototype method exercises both property lookup and its receiver.
  readToken({ headers }: IncomingMessage): string | null {
    const authorization = headers.authorization;
    return authorization?.startsWith(this.authorizationPrefix) ? authorization.slice(this.authorizationPrefix.length) : null;
  }
}

async function start(describe: (info: LocalDaemonInfo) => LocalDaemonInfo = (info) => info) {
  const daemon = await startLocalDaemon(new ContractDaemonOptions(describe));
  running.push(daemon);
  return daemon;
}

/** Use native HTTP so the supplied Host and Origin reach the listener verbatim. */
function status(daemon: RunningLocalDaemon<LocalDaemonInfo>, headers: Record<string, string> = {}): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    get(`${daemon.url}/check`, { agent: false, headers, signal: AbortSignal.timeout(2000) }, (response) => {
      response.on("end", () => resolve(response.statusCode)).on("error", reject).resume();
    }).on("error", reject);
  });
}

it("refuses missing credentials, a foreign Origin and a foreign Host before dispatching", async () => {
  const daemon = await start();
  const authorization = `Bearer ${daemon.info.token}`;
  await expect(status(daemon)).resolves.toBe(401);
  await expect(status(daemon, { authorization, origin: "http://foreign.example" })).resolves.toBe(403);
  await expect(status(daemon, { authorization, host: "foreign.example" })).resolves.toBe(403);
  await expect(status(daemon, { authorization })).resolves.toBe(204);
});

it("accepts a configured extra host with its own https Origin, and no other", async () => {
  const hosts = ["proxied.localhost", "proxied.localhost:8443"];
  const daemon = await startLocalDaemon(Object.assign(new ContractDaemonOptions((info) => info), { extraHosts: () => hosts }));
  running.push(daemon);
  const authorization = `Bearer ${daemon.info.token}`;
  const { port } = daemon.info;
  for (const host of hosts) {
    await expect(status(daemon, { authorization, host })).resolves.toBe(204);
    await expect(status(daemon, { authorization, host, origin: `https://${host}` })).resolves.toBe(204);
    await expect(status(daemon, { host })).resolves.toBe(401);
    for (const origin of [`http://${host}`, "https://evil.localhost", "https://proxied.localhost:9999"]) {
      await expect(status(daemon, { authorization, host, origin })).resolves.toBe(403);
    }
  }
  for (const host of [`localhost:${port}`, "evil.localhost", `proxied.localhost:${port}`, "sub.proxied.localhost"]) {
    await expect(status(daemon, { authorization, host })).resolves.toBe(403);
  }
  await expect(status(daemon, { authorization })).resolves.toBe(204);
  // The extra host's Origin counts only for requests sent to that host.
  await expect(status(daemon, { authorization, origin: "https://proxied.localhost" })).resolves.toBe(403);

  // A host is accepted only while it is configured.
  hosts.length = 0;
  await expect(status(daemon, { authorization, host: "proxied.localhost" })).resolves.toBe(403);
});

it("reads extra hosts through a method that uses its receiver", async () => {
  class ProxiedDaemonOptions extends ContractDaemonOptions {
    readonly hosts = ["proxied.localhost"];
    extraHosts(): readonly string[] {
      return this.hosts;
    }
  }
  const daemon = await startLocalDaemon(new ProxiedDaemonOptions((info) => info));
  running.push(daemon);
  const authorization = `Bearer ${daemon.info.token}`;
  await expect(status(daemon, { authorization, host: "proxied.localhost" })).resolves.toBe(204);
  await expect(status(daemon, { authorization, host: "evil.localhost" })).resolves.toBe(403);
});

it("publishes the running daemon, refuses a second start, and removes the file on close", async () => {
  const daemon = await start();
  const published = await readFile(file, "utf8");
  expect(JSON.parse(published)).toEqual(daemon.info);
  if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);

  await expect(start()).rejects.toMatchObject({ code: "EEXIST" });
  await expect(readFile(file, "utf8")).resolves.toBe(published);

  await daemon.close();
  await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(stat(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
  const restarted = await start();
  expect(restarted.info.token).not.toBe(daemon.info.token);
});

it("publishes only one daemon when two starts race", async () => {
  const results = await Promise.allSettled([start(), start()]);
  expect(results).toEqual(expect.arrayContaining([
    expect.objectContaining({ status: "fulfilled" }),
    expect.objectContaining({ status: "rejected", reason: expect.objectContaining({ code: "EEXIST" }) }),
  ]));
  expect(JSON.parse(await readFile(file, "utf8"))).toEqual(running[0]?.info);
});

it("recovers a dead owner's lock and replaces its discovery record", async () => {
  await runChild(process.execPath, ["--input-type=module", "--eval", `
    import { writeFile } from "node:fs/promises";
    import { withFileLock } from "@devroll/dev/ports";
    await withFileLock(process.argv[1], async () => {
      await writeFile(process.argv[2], JSON.stringify({ pid: process.pid, token: "test-stale-token" }));
      // Exit without giving the lock callback a chance to release ownership.
      process.exit(0);
    });
  `, lockPath, file], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    timeout: 30_000,
  });

  const daemon = await start();
  expect(JSON.parse(await readFile(file, "utf8"))).toEqual(daemon.info);
}, 45_000);

it("releases ownership before returning a startup failure", async () => {
  const failure = new Error("test startup failure");
  await expect(start(() => { throw failure; })).rejects.toBe(failure);
  await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
  await start();
});
