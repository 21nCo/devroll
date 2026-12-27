import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { SCHEMA_VERSION, type Feedback, type FeedbackDraft, type FeedbackStatus } from "@iterbar/core";
import { expect } from "vitest";
import type { RunningDaemon } from "../../daemon/index.js";
import { bearer, json, multipart, send, type MultipartParts } from "../../daemon/test-support/client.js";

/** The structured result of a successful tool call, which may take `timeout` milliseconds. */
export async function ok<T = Record<string, unknown>>(
  client: Client, name: string, args: Record<string, unknown> = {}, timeout = 60_000,
): Promise<T> {
  const result = (await client.callTool({ name, arguments: args }, undefined, { timeout })) as CallToolResult;
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  return result.structuredContent as T;
}

/** Sends feedback the way the dev bar does. */
export async function sendFeedback(
  daemon: RunningDaemon, draft: FeedbackDraft, files: Omit<MultipartParts, "feedback"> = {},
): Promise<Feedback> {
  const form = await multipart({ feedback: draft, ...files });
  const response = await send(daemon.info, {
    method: "POST", path: "/feedback", headers: { ...bearer(daemon.info.token), ...form.headers }, body: form.body,
  });
  expect(response.status, response.text).toBe(201);
  return JSON.parse(response.text) as Feedback;
}

async function post(daemon: RunningDaemon, path: string, body: Record<string, unknown>): Promise<Feedback> {
  const response = await send(daemon.info, {
    method: "POST", path, headers: { ...bearer(daemon.info.token), ...json }, body: JSON.stringify({ schemaVersion: SCHEMA_VERSION, ...body }),
  });
  expect(response.status, response.text).toBe(200);
  return JSON.parse(response.text) as Feedback;
}

/** Posts a user reply the way the dev bar does; resolves with the thread. */
export const userReply = (daemon: RunningDaemon, feedbackId: string, text: string): Promise<Feedback> =>
  post(daemon, `/feedback/${feedbackId}/replies`, { author: { kind: "user", name: null }, text });

/** Sets a status the way the dev bar and older agents do, without keeping the delivery state; resolves with the thread. */
export const plainStatus = (daemon: RunningDaemon, feedbackId: string, status: FeedbackStatus): Promise<Feedback> =>
  post(daemon, `/feedback/${feedbackId}/status`, { status });
