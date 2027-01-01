import { DevrollAgentHomes } from "./agent-homes.js";
import { DevrollAgentPicker } from "./agent-picker.js";
import { DevrollChat } from "./chat.js";
import { DevrollThreadList } from "./thread-list.js";

export { DevrollAgentHomes } from "./agent-homes.js";
export { agentForNewMessage, DevrollAgentPicker, firstUsableChoice, homeOfChoice, homeProblem, MODEL_SUGGESTIONS } from "./agent-picker.js";
export { activityText, DevrollChat, type StarterPrompt } from "./chat.js";
export { agentName } from "./dom.js";
export { renderAgentText } from "./render-text.js";
export { DevrollThreadList, threadTitle, type ThreadFilter } from "./thread-list.js";

/** Registers the iteration elements. Safe to call more than once, and a no-op where there are no custom elements. */
export function defineIterationElements(): void {
  if (typeof customElements === "undefined") return;
  // The picker comes first: the chat creates one in its constructor.
  const elements: ReadonlyArray<readonly [string, CustomElementConstructor]> = [
    ["devroll-agent-picker", DevrollAgentPicker],
    ["devroll-chat", DevrollChat],
    ["devroll-thread-list", DevrollThreadList],
    ["devroll-agent-homes", DevrollAgentHomes],
  ];
  for (const [name, element] of elements) {
    if (!customElements.get(name)) customElements.define(name, element);
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "devroll-chat": DevrollChat;
    "devroll-thread-list": DevrollThreadList;
    "devroll-agent-picker": DevrollAgentPicker;
    "devroll-agent-homes": DevrollAgentHomes;
  }
}
