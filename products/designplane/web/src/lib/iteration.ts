import { createFetchTransport, createIterationClient, type IterationClient } from "@devroll/iteration/client";
import { defineIterationElements } from "@devroll/iteration/ui";
import type { EventStream } from "./events";

export const ITERATION_PREFIX = "/iteration";

/** The chat's client: requests under `/iteration` with the page's key, which also fetch the pictures; events from the page's one socket. */
export function createChatClient(events: EventStream, key: string, send: typeof fetch, origin: string = location.origin): IterationClient {
  defineIterationElements();
  return createIterationClient(createFetchTransport({ baseUrl: origin, prefix: ITERATION_PREFIX, token: key, fetch: send, events: (listener) => events.subscribe(listener) }));
}
