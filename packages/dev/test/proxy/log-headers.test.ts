import { spawn } from "node:child_process";
import { closeSync, writeFileSync } from "node:fs";
import { readFile, stat, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import { matchesProcessIdentity, processBirthSignature } from "../../src/processes/index.js";
import { CADDY_LOG_MAX_BYTES, ensureProxySupervisor, readSupervisorRecord } from "../../src/proxy/index.js";
import { openCaddyLog } from "../../src/proxy/supervision.js";
import { fixtureProcess, signalFixtureProcess } from "../../test-support/child-processes.mjs";
import { route, stopChild, supervisionFixture, waitFor, writeRoutes } from "./supervision-fixture.js";

const { cleanups, stateDirectory, spawnFixture, startSupervisor, fakeController } = supervisionFixture();

const logIO = vi.hoisted(() => ({
  beforeRead: undefined as ((file: unknown) => void) | undefined,
  beforeTruncate: undefined as ((file: unknown) => void) | undefined,
  onAppend: undefined as ((file: unknown, data: unknown) => boolean) | undefined,
  afterRead: undefined as ((file: unknown) => void) | undefined,
  afterTruncate: undefined as ((file: unknown) => void) | undefined,
}));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    appendFileSync(...args: Parameters<typeof fs.appendFileSync>) {
      if (!logIO.onAppend?.(args[0], args[1])) fs.appendFileSync(...args);
    },
    readFileSync(...args: Parameters<typeof fs.readFileSync>) {
      logIO.beforeRead?.(args[0]);
      const data = fs.readFileSync(...args);
      logIO.afterRead?.(args[0]);
      return data;
    },
    truncateSync(...args: Parameters<typeof fs.truncateSync>) {
      logIO.beforeTruncate?.(args[0]);
      fs.truncateSync(...args);
      logIO.afterTruncate?.(args[0]);
    },
  };
});

const VALUE = "test-header-value";
/** A line as Caddy writes it for a failed request without a filter. */
const failed = (value = VALUE, extra: object = {}) => JSON.stringify({ level: "error", ts: 1.5, logger: "http.log.error", msg: "dial tcp: connection refused", request: { method: "GET", uri: "/state", headers: { "X-Made-Up": [value], Accept: ["*/*"] } }, resp_headers: { "X-Answer": [value] }, status: 502, ...extra });
const cleared = '{"level":"error","ts":1.5,"logger":"http.log.error","msg":"dial tcp: connection refused","request":{"method":"GET","uri":"/state"},"status":502}';
/** A line without headers; only its address can hold a query. */
const line = (uri: string) => JSON.stringify({ msg: "incomplete response? plain words", request: { method: "GET", uri }, status: 200 });
const query = "?code=test-query-value&next=/a?b";
const adminQueries = [["ordinary query", query], ["line separator", `${query}\u2028next`]] as const;
/** A supervisor's own line of an earlier release, with a copied line that was cut within the value. */
const copied = `${failed().slice(0, failed().indexOf(VALUE) + 12)}…`;
const exit = { at: "2026-01-01T00:00:00.000Z", pid: 1, code: 1, signal: null, detail: "earlier" };
const olderExit = { ...exit, lastLog: [copied, failed()] };
const olderLine = JSON.stringify({ level: "info", logger: "devfn.supervisor", msg: "Caddy is down; restarting", exit: olderExit });

async function log(stateDir: string, name = "caddy.log"): Promise<string> { return await readFile(path.join(stateDir, name), "utf8"); }

/** Supervises a stand-in for Caddy that exits after `lines` were logged, and returns the lines copied into the record. */
async function copiedLines(lines: string): Promise<string[]> {
  const stateDir = await stateDirectory();
  await writeRoutes(stateDir, [route]);
  await writeFile(path.join(stateDir, "caddy.log"), lines);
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

  it("opens the log when its cleanup warning cannot be delivered", async () => {
    const stateDir = await stateDirectory();
    const file = path.join(stateDir, "caddy.log");
    await writeFile(file, `${failed()}\n`);
    const failWarning = vi.fn(() => { throw Object.assign(new Error("fixture output unavailable"), { code: "EPIPE" }); });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(failWarning);
    logIO.beforeRead = (name) => {
      if (name === file) throw Object.assign(new Error("fixture log unavailable"), { code: "EACCES" });
    };
    logIO.onAppend = (name) => {
      if (name === 2) failWarning();
      return false;
    };
    try {
      closeSync(await openCaddyLog(stateDir));
      expect(failWarning).toHaveBeenCalledOnce();
    } finally {
      logIO.beforeRead = logIO.onAppend = undefined;
      stderr.mockRestore();
    }
  });

  it("copies an address without its query", async () => {
    expect(await copiedLines(`${line(`/callback${query}`)}\n`)).toEqual([line("/callback")]);
  });

  it("keeps an address in the log without its query", async () => {
    const stateDir = await stateDirectory();
    // The third line is a supervisor's own one, with a copied line that was cut within the query.
    const lines = [line(`/callback${query}`), line(`/a"b${query}`), JSON.stringify({ logger: "devfn.supervisor", exit: { ...exit, lastLog: [`${line(`/callback${query}`).slice(0, 90)}…`] } })];
    const kept = [line("/callback"), line('/a"b'), JSON.stringify({ logger: "devfn.supervisor", exit })];
    // One log each, so that no line is cleared only because of another one.
    for (const [index, text] of lines.entries()) {
      await writeFile(path.join(stateDir, "caddy.log"), `${text}\n`);
      closeSync(await openCaddyLog(stateDir));
      expect(await log(stateDir)).toBe(`${kept[index]}\n`);
    }
    // Without a query nothing is written again, also when another field holds a question mark.
    const own = `${line("/callback").replace("200", "200.0")}\n`;
    await writeFile(path.join(stateDir, "caddy.log"), own);
    closeSync(await openCaddyLog(stateDir));
    expect(await log(stateDir)).toBe(own);
  });

  it("keeps a supervisor log line intact when rewriting other lines", async () => {
    const stateDir = await stateDirectory();
    const file = path.join(stateDir, "caddy.log");
    await writeRoutes(stateDir, [route]);
    const copiedEntries = [cleared, JSON.stringify({ msg: "malformed HTTP " })];
    await writeFile(file, `${copiedEntries.join("\n")}\n`);
    const supervisor = startSupervisor(stateDir, { createController: fakeController(stateDir), pollMs: 20, backoffBaseMs: 10 });
    await waitFor(async () => (await readSupervisorRecord(stateDir))?.events.at(-1)?.restartedPid !== undefined);
    supervisor.abort.abort();
    await supervisor.running;
    const own = (await log(stateDir)).split("\n").find((entry) => entry.includes('"msg":"Caddy is down; restarting"'))!;
    await writeFile(file, `${own}\n${olderLine}\n${failed()}\n`);
    closeSync(await openCaddyLog(stateDir));
    expect(await log(stateDir)).toBe(`${own}\n${JSON.stringify({ ...JSON.parse(olderLine), exit })}\n${cleared}\n`);
    expect(JSON.parse(own).exit).toMatchObject({ caddyLines: copiedEntries });
    expect((await readSupervisorRecord(stateDir))?.events.at(-1)?.lastLog).toEqual(copiedEntries);
  });

  it.each(["read", "truncate"] as const)("retries an unavailable log without repeating the warning (%s)", async (operation) => {
    const stateDir = await stateDirectory();
    const file = path.join(stateDir, "caddy.log");
    const caddy = spawnFixture();
    await writeRoutes(stateDir, [route]);
    await writeFile(path.join(stateDir, "proxy-owner.json"), JSON.stringify({ pid: caddy.pid, birthSignature: await processBirthSignature(caddy.pid!), startedAt: new Date().toISOString() }));
    await writeFile(file, `${failed()}\n`);
    const messages: unknown[] = [];
    logIO.onAppend = (name, data) => {
      if (name !== 2) return false;
      messages.push(data);
      return true;
    };
    let attempts = 0;
    const fail = (name: unknown) => {
      if (name !== file) return;
      attempts += 1;
      throw Object.assign(new Error("fixture log unavailable"), { code: "EACCES" });
    };
    if (operation === "read") logIO.beforeRead = fail;
    else logIO.beforeTruncate = fail;
    try {
      startSupervisor(stateDir, { createController: fakeController(stateDir), pollMs: 20 });
      await waitFor(async () => attempts >= 2, 1500);
      expect((await log(stateDir)).includes(VALUE)).toBe(true);
      expect(messages).toEqual([`warning: Older entries in ${JSON.stringify(file)} could not be cleaned. Stop the proxy, delete this file, then start it again.\n`]);
      logIO.beforeRead = logIO.beforeTruncate = undefined;
      await waitFor(async () => !(await log(stateDir)).includes(VALUE));
    } finally {
      logIO.beforeRead = logIO.beforeTruncate = undefined;
      logIO.onAppend = undefined;
    }
  });

  it.each(adminQueries)("keeps an admin error message without the origin query (%s)", async (_label, originQuery) => {
    const prefix = "client is not allowed to access from origin 'https://other.example/callback";
    const refused = (suffix: string) => JSON.stringify({ error: `${prefix}${suffix}'`, status_code: 403 });
    const stateDir = await stateDirectory();
    const file = path.join(stateDir, "caddy.log");
    await writeFile(file, `${refused(originQuery)}\n`);
    closeSync(await openCaddyLog(stateDir));
    expect(await log(stateDir)).toBe(`${refused("")}\n`);
    await utimes(file, 1, 1);
    closeSync(await openCaddyLog(stateDir));
    expect((await stat(file)).mtimeMs).toBe(1000);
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
    const stateDir = await stateDirectory();
    for (const [text, quoted] of messages) for (const field of ["msg", "error"]) {
      await writeFile(path.join(stateDir, "caddy.log"), `${JSON.stringify({ [field]: text + quoted, status: 502 })}\n`);
      closeSync(await openCaddyLog(stateDir));
      expect(await log(stateDir)).toBe(`${JSON.stringify({ [field]: text, status: 502 })}\n`);
    }
    const [text, quoted] = messages[0]!;
    expect(await copiedLines(`${JSON.stringify({ msg: text + quoted })}\n`)).toEqual([JSON.stringify({ msg: text })]);
  });

  it("does not write a log again that stays the same", async () => {
    const file = path.join(await stateDirectory(), "caddy.log");
    await writeFile(file, `${line('/headers":x')}\n`);
    await utimes(file, 1, 1);
    closeSync(await openCaddyLog(path.dirname(file)));
    expect((await stat(file)).mtimeMs).toBe(1000);
  });

  it("copies nothing from a line whose start it did not read", async () => {
    expect(await copiedLines(`${failed(VALUE.repeat(5_000), { last: true })}\nplain words\n`)).toEqual(["plain words"]);
    // The part that is read ends in a value that looks like plain words.
    expect(await copiedLines(`${"-".repeat(70_000)} ${VALUE}\nplain words\n`)).toEqual(["plain words"]);
  });

  it("clears the lines of an earlier release once, and nothing else", async () => {
    const stateDir = await stateDirectory();
    const plain = '{"level":"info","msg":"serving initial configuration"}\nError: plain words\n';
    await writeFile(path.join(stateDir, "caddy.log.1"), `${failed()}\n${plain}`);
    await writeFile(path.join(stateDir, "caddy.log"), `${plain}${olderLine}\n${failed()}\n${failed().slice(0, -40)}`);
    await writeFile(path.join(stateDir, "notes.txt"), failed());
    closeSync(await openCaddyLog(stateDir));
    expect(await log(stateDir, "caddy.log.1")).toBe(`${cleared}\n${plain}`);
    expect(await log(stateDir)).toBe(`${plain}${JSON.stringify({ ...JSON.parse(olderLine), exit })}\n${cleared}`);
    expect(await log(stateDir, "notes.txt")).toBe(failed());

    // Lines this version copied stay, also when the log is opened again.
    const own = `${JSON.stringify({ logger: "devfn.supervisor", exit: { lastLog: [cleared] } })}\n`;
    await writeFile(path.join(stateDir, "caddy.log"), own);
    closeSync(await openCaddyLog(stateDir));
    expect(await log(stateDir)).toBe(own);
  });

  it("clears a line that a running proxy still writes the earlier way", async () => {
    const stateDir = await stateDirectory();
    await writeRoutes(stateDir, [route]);
    const caddy = spawnFixture();
    await writeFile(path.join(stateDir, "proxy-owner.json"), JSON.stringify({ pid: caddy.pid, birthSignature: await processBirthSignature(caddy.pid!), startedAt: new Date().toISOString() }));
    startSupervisor(stateDir, { createController: fakeController(stateDir), pollMs: 20 });
    await waitFor(async () => (await log(stateDir).catch(() => "")).includes("supervising Caddy"));
    await writeFile(path.join(stateDir, "caddy.log"), `${failed()}\n`, { flag: "a" });
    await waitFor(async () => (await log(stateDir)).endsWith(`${cleared}\n`));
    expect(await log(stateDir)).not.toContain(VALUE);
  });

  it("clears a line that brings the log back to the size it had before", async () => {
    const stateDir = await stateDirectory();
    await writeRoutes(stateDir, [route]);
    const caddy = spawnFixture();
    await writeFile(path.join(stateDir, "proxy-owner.json"), JSON.stringify({ pid: caddy.pid, birthSignature: await processBirthSignature(caddy.pid!), startedAt: new Date().toISOString() }));
    startSupervisor(stateDir, { createController: fakeController(stateDir), pollMs: 500 });
    await waitFor(async () => (await log(stateDir).catch(() => "")).includes("supervising Caddy"));
    const file = path.join(stateDir, "caddy.log");
    await writeFile(file, `${failed(VALUE.repeat(40))}\n`, { flag: "a" });
    const { size } = await stat(file);
    await waitFor(async () => (await stat(file)).size < size);
    const room = size - (await stat(file)).size - `${failed("")}\n`.length;
    await writeFile(file, `${failed(VALUE.padEnd(room / 2, "-"))}\n`.padStart(size - (await stat(file)).size, " "), { flag: "a" });
    expect((await stat(file)).size).toBe(size);
    await waitFor(async () => !(await log(stateDir)).includes(VALUE));
  });

  it("checks both logs when the active log returns to its previous size after rotation", async () => {
    const stateDir = await stateDirectory();
    const file = path.join(stateDir, "caddy.log");
    const rotated = path.join(stateDir, "caddy.log.1");
    const caddy = spawnFixture();
    await writeRoutes(stateDir, [route]);
    await writeFile(path.join(stateDir, "proxy-owner.json"), JSON.stringify({ pid: caddy.pid, birthSignature: await processBirthSignature(caddy.pid!), startedAt: new Date().toISOString() }));
    await writeFile(file, "Caddy is ready\n".repeat(100));
    let checked = false;
    logIO.afterRead = (name) => { if (name === file) checked = true; };
    try {
      startSupervisor(stateDir, { createController: fakeController(stateDir), pollMs: 20 });
      await waitFor(async () => checked);
      const { size } = await stat(file);
      const current = `${failed()}\n`.padStart(size, " ");
      logIO.afterTruncate = (name) => {
        if (name !== file) return;
        logIO.afterTruncate = undefined;
        writeFileSync(file, current);
      };
      writeFileSync(file, `${" ".repeat(CADDY_LOG_MAX_BYTES)}\n${failed()}\n`);
      await waitFor(async () => (await stat(rotated).catch(() => undefined)) !== undefined);
      await waitFor(async () => !(await log(stateDir)).includes(VALUE), 1500);
      expect(await log(stateDir)).toBe(`${cleared}\n`);
      expect(await log(stateDir, "caddy.log.1")).toContain(`${cleared}\n`);
      expect(await log(stateDir, "caddy.log.1")).not.toContain(VALUE);
    } finally {
      logIO.afterRead = logIO.afterTruncate = undefined;
    }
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
    for (const name of ["proxy-supervisor.json", "caddy.log"]) expect(await log(stateDir, name)).not.toContain("test-head");
    expect(await ensureProxySupervisor(stateDir, command)).toBe(pid);
  });
});
