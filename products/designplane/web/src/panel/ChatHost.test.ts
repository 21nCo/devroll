import { render, waitFor } from "@testing-library/svelte";
import { expect, it, vi } from "vitest";
import type { Workspace } from "../state/workspace.svelte";
import ChatHost from "./ChatHost.svelte";

interface ChatElement extends HTMLElement { kind: string; anchor: unknown }

function open(over: Partial<Workspace>) {
  const anchor = { surface: { frameId: "landing/hero" } };
  const ws = {
    threadId: null, threadKind: "chat", pendingContext: null, pendingScreenshot: null, commentDraft: null, chatPlace: "landing/hero",
    chatAnchor: anchor, earlierThreads: [], threads: { byId: () => null }, project: { layout: null, places: { plugins: [], brands: [], problems: [] } }, client: {},
    chatDrafts: () => new Map(), clearPending: vi.fn(), threadCreated: vi.fn(), ...over,
  } as unknown as Workspace;
  render(ChatHost, { ws, mode: "light" });
  return { ws, anchor, chat: document.querySelector<ChatElement>("devroll-chat")! };
}

it("keeps a message about its frame when the picked element was taken off", async () => {
  const { chat, anchor } = open({ threadKind: "comment" });
  await waitFor(() => expect(chat.kind).toBe("chat"));
  expect(chat.anchor).toEqual(anchor);
});

it("leaves what the owner turned to meanwhile alone when an earlier message was sent", () => {
  const { ws, chat } = open({ threadId: "thread-other", threadKind: "comment" });
  chat.dispatchEvent(new CustomEvent("devroll-thread-created", { detail: { thread: { id: "thread-new", kind: "comment" } } }));
  chat.dispatchEvent(new CustomEvent("devroll-message-sent", { detail: { threadId: "thread-new" } }));
  expect(ws.threadCreated).not.toHaveBeenCalled();
  expect(ws.clearPending).not.toHaveBeenCalled();
});
