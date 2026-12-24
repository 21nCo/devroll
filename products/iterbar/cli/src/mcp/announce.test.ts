import { readdir, readFile, writeFile } from "node:fs/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { announcementResponseSchema, DAEMON_FEATURES, parseMessage, type Announcement } from "@iterbar/core";
import { iterbarPaths } from "@iterbar/core/node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startDaemon, type RunningDaemon } from "../daemon/index.js";
import { bearer, connectEvents, EventClient } from "../daemon/test-support/client.js";
import { temporaryProject } from "../store/test-support/helpers.js";
import { createIterbarMcpServer } from "./server.js";

const START = Date.parse("2026-11-03T10:00:00.000Z");

let root: string;
/** Everything a test opened, closed in reverse order after it. */
let teardown: (() => unknown)[] = [];
const unexpected: unknown[] = [];

beforeEach(async () => {
  const project = await temporaryProject();
  root = project.root;
  teardown = [project.cleanup];
});

afterEach(async () => {
  for (const step of teardown.reverse()) await step();
  expect(unexpected.splice(0)).toEqual([]);
});

/** A daemon whose clocks stand still, so announcement times are exact. */
async function start(): Promise<RunningDaemon> {
  const daemon = await startDaemon({ projectRoot: root, onError: (error) => unexpected.push(error), now: () => START, elapsed: () => 0 });
  teardown.push(() => daemon.close());
  return daemon;
}

/** An agent: the official SDK client, in process, connected to the Iterbar MCP server for the test project. */
async function connectAgent(): Promise<Client> {
  const mcp = createIterbarMcpServer({ projectRoot: root, onError: (error) => unexpected.push(error) });
  teardown.push(() => mcp.close());
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcp.server.connect(serverTransport);
  const client = new Client({ name: "test-agent", version: "1.0.0" });
  await client.connect(clientTransport);
  teardown.push(() => client.close());
  return client;
}

async function announce(client: Client, args: Record<string, unknown>): Promise<CallToolResult> {
  return (await client.callTool({ name: "announce_update", arguments: args })) as CallToolResult;
}

async function announced(client: Client, args: Record<string, unknown>): Promise<Announcement | null> {
  const result = await announce(client, args);
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  return (result.structuredContent as { announcement: Announcement | null }).announcement;
}

function errorOf(result: CallToolResult): { code: string; message: string } {
  expect(result.isError).toBe(true);
  return (result.structuredContent as { error: { code: string; message: string } }).error;
}

/** What a bar reads from the daemon. */
async function current(daemon: RunningDaemon): Promise<Announcement | null> {
  const response = await fetch(`${daemon.url}/announcement`, { headers: bearer(daemon.info.token) });
  expect(response.status).toBe(200);
  return parseMessage(announcementResponseSchema, await response.json(), "announcement response").announcement;
}

async function events(daemon: RunningDaemon): Promise<EventClient> {
  const result = await connectEvents(daemon.info);
  if (!result.accepted) throw new Error(`events refused: ${result.status} ${result.text}`);
  teardown.push(() => result.client.close());
  return result.client;
}

describe("announce_update", { timeout: 60_000 }, () => {
  it("returns the announcement the bar shows, replaces it with a new one and clears it", async () => {
    const daemon = await start();
    const bar = await events(daemon);
    const agent = await connectAgent();

    const first = await announced(agent, { note: "Switching branches <b>now</b>", etaSeconds: 45 });
    expect(first).toEqual({
      note: "Switching branches <b>now</b>",
      etaSeconds: 45,
      announcedAt: "2026-11-03T10:00:00.000Z",
      expiresAt: "2026-11-03T10:01:15.000Z",
    });
    expect(await bar.next()).toEqual({ schemaVersion: 2, type: "update.announced", announcement: first });
    expect(await current(daemon)).toEqual(first);

    // clear: false is the same as leaving it out.
    const second = await announced(agent, { note: "Running migrations", clear: false });
    expect(second).toEqual({ note: "Running migrations", announcedAt: "2026-11-03T10:00:00.000Z", expiresAt: "2026-11-03T10:01:00.000Z" });
    expect(await bar.next()).toEqual({ schemaVersion: 2, type: "update.announced", announcement: second });
    expect(await current(daemon)).toEqual(second);

    expect(await announced(agent, { clear: true })).toBeNull();
    expect(await bar.next()).toEqual({ schemaVersion: 2, type: "update.announced", announcement: null });
    expect(await current(daemon)).toBeNull();
    // Clearing when there is none is not an error.
    expect(await announced(agent, { clear: true })).toBeNull();
  });

  it("creates no feedback", async () => {
    await start();
    const agent = await connectAgent();
    await announced(agent, { note: "Rebuilding" });
    const listed = (await agent.callTool({ name: "list_feedback", arguments: {} })) as CallToolResult;
    expect(listed.structuredContent).toMatchObject({ items: [] });
    expect(await readdir(iterbarPaths(root).feedbackDirectory).catch(() => [])).toEqual([]);
  });

  it.each([
    ["no note", {}],
    ["an etaSeconds without a note", { etaSeconds: 30 }],
    ["a clear with a note", { clear: true, note: "Rebuilding" }],
  ])("fails with invalid_request for %s and keeps the current announcement", async (_, args) => {
    const daemon = await start();
    const agent = await connectAgent();
    const kept = await announced(agent, { note: "Switching branches", etaSeconds: 60 });
    expect(errorOf(await announce(agent, args)).code).toBe("invalid_request");
    expect(await current(daemon)).toEqual(kept);
  });

  it.each([
    ["a blank note", { note: "  " }],
    ["a note over 200 characters", { note: "n".repeat(201) }],
    ["an etaSeconds of 0", { note: "Rebuilding", etaSeconds: 0 }],
    ["an etaSeconds of 601", { note: "Rebuilding", etaSeconds: 601 }],
  ])("refuses %s before any daemon call", async (_, args) => {
    // No daemon runs, so a call that got past the input check would fail with daemon_unavailable instead.
    const result = await announce(await connectAgent(), args);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("Input validation error");
  });

  it.each([
    ["lists other features only", DAEMON_FEATURES.filter((feature) => feature !== "announcement")],
    ["lists no features", undefined],
  ])("fails with daemon_outdated and changes nothing on a daemon that %s", async (_, features) => {
    const daemon = await start();
    const agent = await connectAgent();
    const kept = await announced(agent, { note: "Switching branches", etaSeconds: 60 });
    const bar = await events(daemon);
    // The daemon.json an older daemon writes. The route behind it still answers, so a request that was sent would show.
    const { daemonFile } = iterbarPaths(root);
    const info = JSON.parse(await readFile(daemonFile, "utf8")) as Record<string, unknown>;
    await writeFile(daemonFile, JSON.stringify({ ...info, features }));

    for (const args of [{ note: "Running migrations" }, { clear: true }]) {
      const error = errorOf(await announce(agent, args));
      expect(error.code).toBe("daemon_outdated");
      expect(error.message).toContain("nothing was sent");
    }
    expect(await current(daemon)).toEqual(kept);
    await expect(bar.next(300)).rejects.toThrow("No daemon event arrived");
  });

  it("fails with daemon_unavailable while no daemon runs", async () => {
    const error = errorOf(await announce(await connectAgent(), { note: "Rebuilding" }));
    expect(error.code).toBe("daemon_unavailable");
    expect(error.message).toContain("iterbar dev");
  });
});
