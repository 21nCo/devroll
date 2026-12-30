import { mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startLocalDaemon, type LocalDaemonInfo, type RunningLocalDaemon, type StartLocalDaemonOptions } from "./index.js";

export interface TestResponse {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: Buffer;
  json(): unknown;
}

export type TestDaemon = RunningLocalDaemon<LocalDaemonInfo>;
type TestDaemonOptions<Route> = Omit<StartLocalDaemonOptions<Route, LocalDaemonInfo>, "name" | "dataDirectory" | "describe" | "readToken">
  & Partial<Pick<StartLocalDaemonOptions<Route, LocalDaemonInfo>, "readToken">>;

const cleanups: Array<() => Promise<void>> = [];

/** The token of an `Authorization: Bearer` header. */
export function bearerToken(header: string | undefined): string | null {
  return header?.startsWith("Bearer ") ? header.slice("Bearer ".length) : null;
}

/** A new empty directory that `stopTestDaemons` removes. */
export async function temporaryDirectory(label: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), `devroll-${label}-`));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

/** Starts a daemon on a free loopback port in its own temporary directory. */
export async function startTestDaemon<Route>(options: TestDaemonOptions<Route>): Promise<TestDaemon> {
  const dataDirectory = await temporaryDirectory("daemon");
  const daemon = await startLocalDaemon<Route, LocalDaemonInfo>({
    name: "test",
    dataDirectory,
    describe: (info) => info,
    readToken: (request) => bearerToken(request.headers.authorization),
    ...options,
  });
  cleanups.unshift(() => daemon.close());
  return daemon;
}

/** Closes every daemon and removes every directory the helpers above made. Call from `afterEach`. */
export async function stopTestDaemons(): Promise<void> {
  for (const cleanup of cleanups.splice(0)) await cleanup();
}

/** Uses native HTTP so the supplied headers reach the listener verbatim. */
export function send(
  daemon: TestDaemon,
  path: string,
  options: { method?: string; headers?: Record<string, string>; token?: boolean; body?: string | Uint8Array } = {},
): Promise<TestResponse> {
  const headers = { ...(options.token === false ? {} : { authorization: `Bearer ${daemon.info.token}` }), ...options.headers };
  return new Promise((resolve, reject) => {
    // A path given as an option is sent as written; a URL would be normalised first.
    const target = { host: daemon.info.host, port: daemon.info.port, path };
    const outgoing = httpRequest({ ...target, agent: false, method: options.method ?? "GET", headers, signal: AbortSignal.timeout(5000) }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("error", reject);
      response.on("end", () => {
        const body = Buffer.concat(chunks);
        resolve({ status: response.statusCode ?? 0, headers: response.headers, body, json: () => JSON.parse(body.toString("utf8")) as unknown });
      });
    });
    outgoing.on("error", reject);
    outgoing.end(options.body);
  });
}
