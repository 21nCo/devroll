// DOM helpers for the element tests. Not part of the package's entries.
import { createIterationClient, type IterationClient } from "../client/index.js";
import { fakeDaemon, type FakeCall, type FakeDaemonData } from "../client/test-helpers.js";
import { defineIterationElements } from "./index.js";

type IterationTag = "devroll-chat" | "devroll-thread-list" | "devroll-agent-picker" | "devroll-agent-homes";

/** A client that has loaded `data` from a fake daemon; the calls of that first load are forgotten. */
export async function loadedClient(data: FakeDaemonData = {}, handler?: (call: FakeCall) => unknown) {
  const daemon = fakeDaemon(data, handler);
  const client = createIterationClient(daemon.transport);
  await client.refresh();
  daemon.calls.length = 0;
  return { daemon, client };
}

export function mount<K extends IterationTag>(tag: K, client: IterationClient): HTMLElementTagNameMap[K] {
  defineIterationElements();
  const element = document.createElement(tag);
  element.client = client;
  document.body.append(element);
  return element;
}

/** The element with `data-role="role"` in `host`'s shadow tree. */
export function part<T extends HTMLElement = HTMLElement>(host: HTMLElement, role: string): T {
  const found = host.shadowRoot?.querySelector<T>(`[data-role="${role}"]`);
  if (!found) throw new Error(`No ${role} in <${host.localName}>`);
  return found;
}

export function parts(host: HTMLElement, selector: string): HTMLElement[] {
  return Array.from(host.shadowRoot?.querySelectorAll<HTMLElement>(selector) ?? []);
}

export function has(host: HTMLElement, role: string): boolean {
  return parts(host, `[data-role="${role}"]`).length > 0;
}

/** Sets a field's value the way typing or choosing does. */
export function enter(field: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string): void {
  field.value = value;
  field.dispatchEvent(new Event("input", { bubbles: true }));
  field.dispatchEvent(new Event("change", { bubbles: true }));
}

export function submit(form: HTMLElement): void {
  form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
}

/** Records the `detail` of every `type` event that reaches the document body. */
export function recordEvents(...types: string[]): Array<{ type: string; detail: unknown }> {
  const seen: Array<{ type: string; detail: unknown }> = [];
  for (const type of types) {
    document.body.addEventListener(type, (event) => seen.push({ type, detail: (event as CustomEvent<unknown>).detail }));
  }
  return seen;
}
