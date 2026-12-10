import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { sendEmpty, startLocalDaemon, type LocalDaemonInfo, type RunningLocalDaemon } from "./index.js";

let directory: string;
let file: string;
const running: RunningLocalDaemon<LocalDaemonInfo>[] = [];

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "devroll-daemon-contract-"));
  file = join(directory, "daemon.json");
});

afterEach(async () => {
  try {
    await Promise.all(running.splice(0).map((daemon) => daemon.close()));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

async function start() {
  const daemon = await startLocalDaemon({
    name: "contract",
    dataDirectory: directory,
    describe: (info) => info,
    routes: {
      match: (method, pathname) => method === "GET" && pathname === "/check"
        ? { kind: "found", name: "check", params: {} }
        : { kind: "not_found" },
      handle: (_route, { response, headers }) => sendEmpty(response, 204, headers),
    },
  });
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

it("publishes the running daemon, refuses a second start, and removes the file on close", async () => {
  const daemon = await start();
  const published = await readFile(file, "utf8");
  expect(JSON.parse(published)).toEqual(daemon.info);
  if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);

  await expect(start()).rejects.toMatchObject({ code: "EEXIST" });
  await expect(readFile(file, "utf8")).resolves.toBe(published);

  await daemon.close();
  await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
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
