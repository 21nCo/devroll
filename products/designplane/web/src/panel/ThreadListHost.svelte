<script lang="ts">
  import type { Workspace } from "../state/workspace.svelte";
  import type { ThemeMode } from "../theme/appearance";
  import { detailField, listen, setProperties } from "./elements";

  let { ws, mode }: { ws: Workspace; mode: ThemeMode } = $props();

  let element = $state<HTMLElement>();

  $effect(() => {
    setProperties(element, { agentRouting: true, filter: ws.agentChat ? {} : { kinds: ["comment"] }, client: ws.client, selectedThreadId: ws.threadId });
  });

  $effect(() => {
    if (!element) return;
    const stop = listen(element, {
      "devroll-thread-selected": (detail) => {
        const threadId = detailField(detail, "threadId");
        if (typeof threadId === "string") ws.openThread(threadId);
      },
      // Highlights the thread's pin on the canvas while the list reports a hovered thread.
      "devroll-thread-hovered": (detail) => {
        ws.hoveredThreadId = detailField(detail, "threadId") ?? null;
      },
    });
    return () => {
      stop();
      ws.hoveredThreadId = null;
    };
  });
</script>

<devroll-thread-list bind:this={element} class="block h-full min-h-0 overflow-y-auto" data-theme={mode}></devroll-thread-list>
