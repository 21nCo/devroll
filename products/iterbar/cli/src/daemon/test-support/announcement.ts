import { announcementResponseSchema, parseMessage, type Announcement } from "@iterbar/core";
import { expect } from "vitest";
import type { RunningDaemon } from "../daemon.js";
import { bearer, connectEvents, type EventClient } from "./client.js";

/** The announcement in a successful `/announcement` answer. */
export async function announced(response: Response): Promise<Announcement | null> {
  expect(response.status).toBe(200);
  return parseMessage(announcementResponseSchema, await response.json(), "announcement response").announcement;
}

/** What a bar reads from the daemon. */
export async function currentAnnouncement(daemon: RunningDaemon): Promise<Announcement | null> {
  return announced(await fetch(`${daemon.url}/announcement`, { headers: bearer(daemon.info.token) }));
}

/** A connected `/events` client; the caller closes it. */
export async function acceptedEvents(daemon: RunningDaemon): Promise<EventClient> {
  const result = await connectEvents(daemon.info);
  if (!result.accepted) throw new Error(`events refused: ${result.status} ${result.text}`);
  return result.client;
}
