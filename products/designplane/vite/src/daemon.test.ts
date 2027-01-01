import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openFileUrl } from "@designplane/core/node";
import { CliMissingError, DaemonLink, type StartDaemon } from "./daemon.js";

interface Received {
  readonly method: string;
  readonly url: string;
  readonly authorization: string | undefined;
  readonly body: unknown;
}

/** A server that takes `POST /origins` as the Designplane daemon does, for one token. */
class FakeDaemon {
  readonly received: Received[] = [];
  /** Set to answer every request with this status instead. */
  status: number | null = null;
  /** How many of the next requests get no answer. */
  silent = 0;
  readonly token: string;
  readonly #server: Server;

  constructor(token: string) {
    this.token = token;
    this.#server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const { authorization } = request.headers;
        this.received.push({ method: request.method ?? "", url: request.url ?? "", authorization, body: JSON.parse(Buffer.concat(chunks).toString() || "null") });
        if (this.silent > 0) return void (this.silent -= 1);
        const status = this.status ?? (authorization === `Bearer ${this.token}` ? 200 : 401);
        response.writeHead(status, { "content-type": "application/json" }).end("{}");
      });
    });
  }

  get port(): number {
    return (this.#server.address() as AddressInfo).port;
  }

  listen(): Promise<void> {
    return new Promise((done) => this.#server.listen(0, "127.0.0.1", done));
  }

  close(): Promise<void> {
    return new Promise((done) => {
      this.#server.close(() => done());
      this.#server.closeAllConnections();
    });
  }

  /** Writes the project's daemon.json for this server, as a daemon does once it listens. */
  publish(projectRoot: string, pid = process.pid): Promise<void> {
    return writeDaemonFile(projectRoot, { port: this.port, token: this.token, pid });
  }
}

async function writeDaemonFile(projectRoot: string, daemon: { port: number; token: string; pid: number }): Promise<void> {
  await mkdir(join(projectRoot, ".designplane"), { recursive: true });
  await writeFile(join(projectRoot, ".designplane", "daemon.json"), JSON.stringify({
    host: "127.0.0.1", ...daemon, startedAt: new Date().toISOString(), projectRoot, devServerOrigin: null, version: "0.0.1",
  }));
}

const REGISTRATION = { origins: ["http://127.0.0.1:5173", "http://localhost:5173"], devServerOrigin: "http://localhost:5173" };
const neverStarts: StartDaemon = () => Promise.reject(new Error("no daemon should be started in this test"));

let root: string;
let daemons: FakeDaemon[];
let links: DaemonLink[];

async function daemon(token: string): Promise<FakeDaemon> {
  const one = new FakeDaemon(token);
  await one.listen();
  daemons.push(one);
  return one;
}

function link(start: StartDaemon = neverStarts): DaemonLink {
  const one = new DaemonLink(root, { start, requestTimeoutMs: 1000, startWaitMs: 400 });
  links.push(one);
  return one;
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "designplane-link-")));
  daemons = [];
  links = [];
});

afterEach(async () => {
  await Promise.all(links.map((one) => one.close()));
  await Promise.all(daemons.map((one) => one.close()));
  await rm(root, { recursive: true, force: true });
});

describe("DaemonLink", () => {
  it("registers the dev server's origins with the running daemon, using its token", async () => {
    const running = await daemon("fake-token-one");
    await running.publish(root);
    const access = await link().connect(REGISTRATION);
    expect(access).toEqual({
      daemonUrl: `http://127.0.0.1:${running.port}`, token: "fake-token-one", canvasUrl: `http://127.0.0.1:${running.port}/`, openUrl: openFileUrl(root), started: false,
    });
    expect(running.received).toEqual([{ method: "POST", url: "/origins", authorization: "Bearer fake-token-one", body: REGISTRATION }]);
  });

  it("asks a daemon that did not answer in time a second time, and only a second time", async () => {
    const running = await daemon("fake-token-one");
    await running.publish(root);
    const one = new DaemonLink(root, { start: neverStarts, requestTimeoutMs: 100, startWaitMs: 400 });
    links.push(one);
    running.silent = 1;
    expect((await one.connect(REGISTRATION)).token).toBe("fake-token-one");
    expect(running.received).toHaveLength(2);
    running.silent = 2;
    await expect(one.connect(REGISTRATION)).rejects.toThrow(/did not answer in time/);
    expect(running.received).toHaveLength(4);
  });

  it("leaves devServerOrigin out while it is not known", async () => {
    const running = await daemon("fake-token-one");
    await running.publish(root);
    await link().connect({ origins: ["https://tunnel.example"], devServerOrigin: null });
    expect(running.received[0]!.body).toEqual({ origins: ["https://tunnel.example"] });
  });

  it("names the dev server's base path with its origin, and leaves out the root every daemon assumes", async () => {
    const running = await daemon("fake-token-one");
    await running.publish(root);
    const one = link();
    await one.connect({ ...REGISTRATION, devServerBase: "/app/" });
    await one.connect({ ...REGISTRATION, devServerBase: "/" });
    // A base without the origin it belongs to says nothing.
    await one.connect({ origins: ["https://tunnel.example"], devServerOrigin: null, devServerBase: "/app/" });
    expect(running.received.map(({ body }) => body)).toEqual([
      { ...REGISTRATION, devServerBase: "/app/" }, REGISTRATION, { origins: ["https://tunnel.example"] },
    ]);
  });

  it("registers again on every connect, and follows a daemon that restarted on another port with another token", async () => {
    const first = await daemon("fake-token-one");
    await first.publish(root);
    const one = link();
    await one.connect(REGISTRATION);
    await one.connect(REGISTRATION);
    expect(first.received).toHaveLength(2);

    const second = await daemon("fake-token-two");
    await second.publish(root);
    const access = await one.connect(REGISTRATION);
    expect(access.token).toBe("fake-token-two");
    expect(second.received).toHaveLength(1);
    expect(first.received).toHaveLength(2);
  });

  it("does not use the daemon a copied daemon.json names for another project", async () => {
    const other = await daemon("fake-token-other");
    await other.publish(root);
    const file = join(root, ".designplane", "daemon.json");
    const info = JSON.parse(await readFile(file, "utf8")) as object;
    await writeFile(file, JSON.stringify({ ...info, projectRoot: `${root}-original` }));
    await expect(link().connect(REGISTRATION)).rejects.toThrow(/no daemon should be started/);
    expect(other.received).toEqual([]);
  });

  it("starts a daemon when the project has none, and closes it with the link", async () => {
    const started = await daemon("fake-token-own");
    const close = vi.fn();
    const start = vi.fn<StartDaemon>(async (projectRoot) => {
      await started.publish(projectRoot);
      return { close };
    });
    const one = link(start);
    const access = await one.connect(REGISTRATION);
    expect(start).toHaveBeenCalledExactlyOnceWith(root);
    expect(access).toMatchObject({ token: "fake-token-own", started: true });
    await one.connect(REGISTRATION);
    expect(start).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
    await one.close();
    expect(close).toHaveBeenCalledOnce();
    await expect(one.connect(REGISTRATION)).rejects.toThrow(/closed/);
  });

  it("starts a daemon when daemon.json names a process that is gone, a dead port or a server that refuses the token", async () => {
    const started = await daemon("fake-token-own");
    const start = vi.fn<StartDaemon>(async (projectRoot) => {
      await started.publish(projectRoot);
      return {};
    });

    // No process has this id: above the largest a system hands out.
    await started.publish(root, 2 ** 31 - 2);
    expect((await link(start).connect(REGISTRATION)).started).toBe(true);
    expect(start).toHaveBeenCalledTimes(1);
    await Promise.all(links.splice(0).map((one) => one.close()));

    const stopped = await daemon("fake-token-old");
    await stopped.publish(root);
    await stopped.close();
    expect((await link(start).connect(REGISTRATION)).token).toBe("fake-token-own");
    expect(start).toHaveBeenCalledTimes(2);
    await Promise.all(links.splice(0).map((one) => one.close()));

    const stranger = await daemon("another-servers-token");
    await writeDaemonFile(root, { port: stranger.port, token: "fake-token-old", pid: process.pid });
    expect((await link(start).connect(REGISTRATION)).token).toBe("fake-token-own");
    expect(start).toHaveBeenCalledTimes(3);
    expect(stranger.received[0]!.authorization).toBe("Bearer fake-token-old");
  });

  it("keeps a daemon it started while another dev server of the process still uses it", async () => {
    const started = await daemon("fake-token-own");
    const close = vi.fn();
    const start = vi.fn<StartDaemon>(async (projectRoot) => {
      await started.publish(projectRoot);
      return { close };
    });
    const before = link(start);
    await before.connect(REGISTRATION);
    // A restarted dev server connects before the old one closes.
    const after = link(start);
    expect((await after.connect(REGISTRATION)).started).toBe(true);
    expect(start).toHaveBeenCalledOnce();
    await before.close();
    expect(close).not.toHaveBeenCalled();
    await after.connect(REGISTRATION);
    await after.close();
    expect(close).toHaveBeenCalledOnce();
  });

  it("says that the CLI is missing when no daemon runs and none can be started", async () => {
    const start = vi.fn<StartDaemon>(() => Promise.reject(new CliMissingError()));
    const one = link(start);
    await expect(one.connect(REGISTRATION)).rejects.toBeInstanceOf(CliMissingError);
    // The next connect tries again: the CLI may have been installed, or `designplane dev` started.
    const running = await daemon("fake-token-one");
    await running.publish(root);
    expect((await one.connect(REGISTRATION)).started).toBe(false);
    expect(start).toHaveBeenCalledOnce();
  });

  it("fails when a started daemon never writes daemon.json", async () => {
    const close = vi.fn();
    await expect(link(async () => ({ close })).connect(REGISTRATION)).rejects.toThrow(/did not write \.designplane\/daemon\.json/);
    expect(close).toHaveBeenCalledOnce();
  });

  it("keeps the daemon and reports the answer when it refuses the registration", async () => {
    const running = await daemon("fake-token-one");
    await running.publish(root);
    running.status = 400;
    const start = vi.fn<StartDaemon>(neverStarts);
    await expect(link(start).connect(REGISTRATION)).rejects.toThrow(/answered HTTP 400/);
    expect(start).not.toHaveBeenCalled();
  });

  it("refuses to connect without an origin", async () => {
    await expect(link().connect({ origins: [], devServerOrigin: null })).rejects.toThrow(/no origin/);
  });
});
