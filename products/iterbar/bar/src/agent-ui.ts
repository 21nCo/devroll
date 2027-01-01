// The part of the bar that talks to the built-in agent: the client of the daemon's iteration routes and the chat
// elements. It is built as its own file and loaded on first use (see BarAgent.use), so a page that never opens a
// chat does not load it.
export { createFetchTransport, createIterationClient } from "@devroll/iteration/client";
export { defineIterationElements } from "@devroll/iteration/ui";
