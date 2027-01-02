import { spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { matchesProcessIdentity } from "../../src/processes/index.js";
import { ensureProxySupervisor, readSupervisorRecord } from "../../src/proxy/index.js";
import { fixtureProcess, signalFixtureProcess } from "../../test-support/child-processes.mjs";
import { checkLogWarningPipe } from "../../test-support/log-warning-pipe.mjs";
import { route, stopChild, supervisionFixture, waitFor, writeRoutes } from "./supervision-fixture.js";

const { cleanups, stateDirectory, startSupervisor, fakeController } = supervisionFixture();

const VALUE = "test-header-value";
/** A line as Caddy writes it for a failed request without a filter. */
const failed = (value = VALUE, extra: object = {}) => JSON.stringify({ level: "error", ts: 1.5, logger: "http.log.error", msg: "dial tcp: connection refused", request: { method: "GET", host: "app.localhost", remote_ip: "127.0.0.1", uri: "/state", headers: { "X-Made-Up": [value], Accept: ["*/*"] } }, resp_headers: { "X-Answer": [value] }, status: 502, ...extra });
const cleared = '{"level":"error","ts":1.5,"logger":"http.log.error","msg":"dial tcp: connection refused","request":{"method":"GET","host":"app.localhost","remote_ip":"127.0.0.1"},"status":502}';
/** A line without headers, with the addresses of a site's request and of an admin request when they are given. */
const line = (uri?: string) => JSON.stringify({ msg: "incomplete response? plain words", uri, request: { method: "GET", host: "app.localhost", uri }, status: 200 });
const query = "?code=test-query-value&next=/a?b";
const adminQueries = [["ordinary query", query], ["line separator", `${query}\u2028next`]] as const;
/** A supervisor's own line of an earlier release, with a copied line that was cut within the value. */
const copied = `${failed().slice(0, failed().indexOf(VALUE) + 12)}…`;
const NO_MESSAGE = "Caddy gave no message that Devroll may show. Look whether the ports it uses are free, then start again.";
const exit = { at: "2026-01-01T00:00:00.000Z", pid: 1, code: 1, signal: null, detail: "earlier" };
const olderExit = { ...exit, lastLog: [copied, failed()] };

async function log(stateDir: string, name = "proxy.log"): Promise<string> { return await readFile(path.join(stateDir, name), "utf8"); }

/** Supervises a stand-in for Caddy that exits after `lines` were logged, and returns the lines copied into the record. */
async function copiedLines(lines: string): Promise<string[]> {
  const stateDir = await stateDirectory();
  await writeRoutes(stateDir, [route]);
  await writeFile(path.join(stateDir, "proxy.log"), lines);
  const { abort, running } = startSupervisor(stateDir, { createController: fakeController(stateDir), pollMs: 20, backoffBaseMs: 10 });
  await waitFor(async () => (await readSupervisorRecord(stateDir))?.events.at(-1)?.restartedPid !== undefined);
  abort.abort();
  await running;
  expect(await readFile(path.join(stateDir, "proxy-supervisor.json"), "utf8")).not.toContain("test-head");
  return (await readSupervisorRecord(stateDir))!.events.at(-1)!.lastLog!;
}

describe("local proxy: request details in its own output", () => {
  it("copies the last lines without them, whatever wrote the lines", async () => {
    // The long value puts the end of the copied line far beyond its limit, and the broken line was never finished.
    const broken = failed().slice(0, failed().indexOf(VALUE) + VALUE.length);
    expect(await copiedLines(`${failed(VALUE.repeat(60))}\n${broken}\nError: plain words of Caddy\n`)).toEqual([cleared, "Error: plain words of Caddy"]);
  });

  it.skipIf(process.platform === "win32").each(["full", "closed"])("opens the log with a %s stderr pipe and removes the listener", async (mode) => {
    await checkLogWarningPipe(mode, await stateDirectory());
  }, 10_000);

  it("says that Caddy gave no message when no line names an error or a signal", async () => {
    const info = '{"level":"info","msg":"serving initial configuration"}', stop = '{"level":"info","msg":"shutting down apps, then terminating","signal":"SIGTERM"}';
    expect(await copiedLines(`${info}\n`)).toEqual([info, NO_MESSAGE]);
    expect(await copiedLines("")).toEqual([NO_MESSAGE]);
    expect(await copiedLines(`${info}\n${stop}\n`)).toEqual([info, stop]);
  });

  it("copies a line without the path and the query of its request", async () => {
    expect(await copiedLines(`${line(`/callback${query}`)}\n`)).toEqual([line()]);
  });

  it.each(adminQueries)("copies an admin error message without the origin query (%s)", async (_label, originQuery) => {
    const message = "client is not allowed to access from origin 'https://other.example/callback";
    expect(await copiedLines(`${JSON.stringify({ error: `${message}${originQuery}'` })}\n`))
      .toEqual([JSON.stringify({ error: `${message}'` })]);
  });

  it("cuts a message before the part of an answer that it quotes", async () => {
    // Texts of Caddy 2.10.2 and 2.11.9 for answers that cannot be read; the newer one also quotes a header line.
    const broken = "net/http: HTTP/1.x transport connection broken: ";
    const messages = [
      ["malformed MIME header line", `: X(Token): ${VALUE}`], ["malformed MIME header line", `: "X(Token): ${VALUE}"`], ["malformed MIME header initial line", `:  ${VALUE}: a`],
      ["malformed MIME header", `: missing colon: "${VALUE}"`], ["malformed HTTP response", ` "${VALUE}"`], ["malformed HTTP status code", ` "${VALUE}"`], ["bad Content-Length", ` "${VALUE}"`],
      ["unsupported transfer encoding", `: "${VALUE}"`], ["http: message cannot contain multiple Content-Length headers", `; got ["1" "${VALUE}"]`],
    ].map(([text, quoted]) => [`${broken}${text}`, quoted!] as const);
    messages.push(["Unsolicited response received on idle HTTP channel starting with", ` "HTTP/1.1 200 OK\\r\\nX-Late: ${VALUE}\\r\\n"; err=<nil>`]);
    for (const [text, quoted] of messages) for (const field of ["msg", "error"]) {
      expect(await copiedLines(`${JSON.stringify({ [field]: text + quoted, status: 502 })}\n`)).toEqual([JSON.stringify({ [field]: text, status: 502 })]);
    }
  });

  it("copies nothing from a line whose start it did not read", async () => {
    expect(await copiedLines(`${failed(VALUE.repeat(5_000), { last: true })}\nplain words\n`)).toEqual(["plain words"]);
    // The part that is read ends in a value that looks like plain words.
    expect(await copiedLines(`${"-".repeat(70_000)} ${VALUE}\nplain words\n`)).toEqual(["plain words"]);
  });

  it.skipIf(process.platform === "win32")("replaces an earlier release's supervisor and drops only the lines it copied", async () => {
    const stateDir = await stateDirectory();
    const older = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
    cleanups.push(async () => { await stopChild(older); });
    const identity = (await fixtureProcess(older))!;
    const record = { pid: identity.pid, birthSignature: identity.birthSignature, startedAt: new Date().toISOString(), state: "watching", updatedAt: new Date().toISOString(), protocol: 2, events: [olderExit] };
    await writeFile(path.join(stateDir, "proxy-supervisor.json"), JSON.stringify(record));
    await writeFile(path.join(stateDir, "caddy.log"), `${failed()}\n`);
    const command = { command: process.execPath, args: ["-e", "setTimeout(() => {}, 15000)"] };
    const pid = await ensureProxySupervisor(stateDir, command);
    const next = (await readSupervisorRecord(stateDir))!;
    cleanups.push(async () => { await signalFixtureProcess(next, "SIGKILL", true); });
    expect(await matchesProcessIdentity(identity.pid, identity.birthSignature)).toBe(false);
    expect(pid).not.toBe(identity.pid);
    expect(next.events).toEqual([exit]);
    expect(await log(stateDir, "proxy-supervisor.json")).not.toContain("test-head");
    // Caddy was not started, so the earlier log stays.
    expect(await log(stateDir, "caddy.log")).toBe(`${failed()}\n`);
    expect(await ensureProxySupervisor(stateDir, command)).toBe(pid);
  });
});
