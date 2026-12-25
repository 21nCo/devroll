import { readdir, readFile, writeFile } from "node:fs/promises";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { DAEMON_FEATURES, type Announcement } from "@iterbar/core";
import { iterbarPaths } from "@iterbar/core/node";
import { describe, expect, it } from "vitest";
import type { RunningDaemon } from "../daemon/index.js";
import { acceptedEvents, currentAnnouncement } from "../daemon/test-support/announcement.js";
import type { EventClient } from "../daemon/test-support/client.js";
import { useMcpProject } from "./test-support/agent.js";

const START = Date.parse("2026-11-03T10:00:00.000Z");

const project = useMcpProject({ name: "test-agent", version: "1.0.0" });

/** A daemon whose clocks stand still, so announcement times are exact. */
const start = () => project.startDaemon({ now: () => START, elapsed: () => 0 });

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

async function events(daemon: RunningDaemon): Promise<EventClient> {
  const client = await acceptedEvents(daemon);
  project.onClose(() => client.close());
  return client;
}

describe("announce_update", { timeout: 60_000 }, () => {
  it("returns the announcement connected bars receive, replaces it with a new one and clears it", async () => {
    const daemon = await start();
    const bar = await events(daemon);
    const agent = await project.connectAgent();

    const first = await announced(agent, { note: "Switching branches <b>now</b>", etaSeconds: 45 });
    expect(first).toEqual({
      note: "Switching branches <b>now</b>",
      etaSeconds: 45,
      announcedAt: "2026-11-03T10:00:00.000Z",
      expiresAt: "2026-11-03T10:01:15.000Z",
    });
    expect(await bar.next()).toEqual({ schemaVersion: 2, type: "update.announced", announcement: first });
    expect(await currentAnnouncement(daemon)).toEqual(first);

    // clear: false is the same as leaving it out.
    const second = await announced(agent, { note: "Running migrations", clear: false });
    expect(second).toEqual({ note: "Running migrations", announcedAt: "2026-11-03T10:00:00.000Z", expiresAt: "2026-11-03T10:01:00.000Z" });
    expect(await bar.next()).toEqual({ schemaVersion: 2, type: "update.announced", announcement: second });
    expect(await currentAnnouncement(daemon)).toEqual(second);

    expect(await announced(agent, { clear: true })).toBeNull();
    expect(await bar.next()).toEqual({ schemaVersion: 2, type: "update.announced", announcement: null });
    expect(await currentAnnouncement(daemon)).toBeNull();
    // Clearing when there is none is not an error.
    expect(await announced(agent, { clear: true })).toBeNull();
  });

  it("leaves another agent's newer announcement in place when an agent clears its own", async () => {
    const daemon = await start();
    const first = await project.connectAgent();
    const second = await project.connectAgent();
    await announced(first, { note: "Switching branches" });
    const newer = await announced(second, { note: "Running migrations", etaSeconds: 60 });
    const bar = await events(daemon);

    expect(await announced(first, { clear: true })).toEqual(newer);
    expect(await currentAnnouncement(daemon)).toEqual(newer);
    await expect(bar.next(300)).rejects.toThrow("No daemon event arrived");

    expect(await announced(second, { clear: true })).toBeNull();
    expect(await currentAnnouncement(daemon)).toBeNull();

    // A repeated clear spares a newer announcement as well.
    const next = await announced(first, { note: "Installing dependencies" });
    expect(await announced(second, { clear: true })).toEqual(next);
    expect(await currentAnnouncement(daemon)).toEqual(next);
  });

  it("clears the current announcement for an agent whose MCP server has made none", async () => {
    const daemon = await start();
    await announced(await project.connectAgent(), { note: "Switching branches" });
    expect(await announced(await project.connectAgent(), { clear: true })).toBeNull();
    expect(await currentAnnouncement(daemon)).toBeNull();
  });

  it("creates no feedback", async () => {
    await start();
    const agent = await project.connectAgent();
    await announced(agent, { note: "Rebuilding" });
    const listed = (await agent.callTool({ name: "list_feedback", arguments: {} })) as CallToolResult;
    expect(listed.structuredContent).toMatchObject({ items: [] });
    expect(await readdir(iterbarPaths(project.root).feedbackDirectory)).toEqual([]);
  });

  it.each([
    ["no note", {}],
    ["an etaSeconds without a note", { etaSeconds: 30 }],
    ["a clear with a note", { clear: true, note: "Rebuilding" }],
  ])("fails with invalid_request for %s and keeps the current announcement", async (_, args) => {
    const daemon = await start();
    const agent = await project.connectAgent();
    const kept = await announced(agent, { note: "Switching branches", etaSeconds: 60 });
    expect(errorOf(await announce(agent, args)).code).toBe("invalid_request");
    expect(await currentAnnouncement(daemon)).toEqual(kept);
  });

  it.each([
    ["a blank note", { note: "  " }],
    ["a note over 200 characters", { note: "n".repeat(201) }],
    ["an etaSeconds of 0", { note: "Rebuilding", etaSeconds: 0 }],
    ["an etaSeconds of 601", { note: "Rebuilding", etaSeconds: 601 }],
  ])("refuses %s before any daemon call", async (_, args) => {
    // No daemon runs, so a call that got past the input check would fail with daemon_unavailable instead.
    const result = await announce(await project.connectAgent(), args);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("Input validation error");
  });

  it.each([
    ["lists other features only", DAEMON_FEATURES.filter((feature) => feature !== "announcement")],
    ["lists no features", undefined],
  ])("fails with daemon_outdated and changes nothing on a daemon that %s", async (_, features) => {
    const daemon = await start();
    const agent = await project.connectAgent();
    const kept = await announced(agent, { note: "Switching branches", etaSeconds: 60 });
    const bar = await events(daemon);
    // The daemon.json an older daemon writes. The route behind it still answers, so a request that was sent would show.
    const { daemonFile } = iterbarPaths(project.root);
    const info = JSON.parse(await readFile(daemonFile, "utf8")) as Record<string, unknown>;
    await writeFile(daemonFile, JSON.stringify({ ...info, features }));

    for (const args of [{ note: "Running migrations" }, { clear: true }]) {
      const error = errorOf(await announce(agent, args));
      expect(error.code).toBe("daemon_outdated");
      expect(error.message).toContain("nothing was sent");
    }
    expect(await currentAnnouncement(daemon)).toEqual(kept);
    await expect(bar.next(300)).rejects.toThrow("No daemon event arrived");
  });

  it("fails with daemon_unavailable while no daemon runs", async () => {
    const error = errorOf(await announce(await project.connectAgent(), { note: "Rebuilding" }));
    expect(error.code).toBe("daemon_unavailable");
    expect(error.message).toContain("iterbar dev");
  });
});
