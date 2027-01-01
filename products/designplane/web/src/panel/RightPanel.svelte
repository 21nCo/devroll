<script lang="ts">
  import { Button } from "@uifn/components-svelte/button";
  import { Tabs, type ComposedTab } from "@uifn/components-svelte/composed";
  import { PANEL_MAX_WIDTH, PANEL_MIN_WIDTH, type Workspace } from "../state/workspace.svelte";
  import type { ThemeMode } from "../theme/appearance";
  import Icon from "../ui/Icon.svelte";
  import IconButton from "../ui/IconButton.svelte";
  import ChatHost from "./ChatHost.svelte";
  import ThreadListHost from "./ThreadListHost.svelte";
  import { resizeHandle } from "./resize";

  let { ws, mode }: { ws: Workspace; mode: ThemeMode } = $props();

  const showConversation = $derived(ws.agentChat || ws.threadId !== null || ws.commentDraft !== null);
  const tabs = $derived<ComposedTab[]>([
    { value: "threads", label: ws.agentChat ? "Threads" : "Comments" },
    ...(showConversation ? [{ value: "chat", label: ws.agentChat ? "Chat" : "Comment" }] : []),
  ]);
  const selectedTab = $derived(showConversation ? ws.panelTab : "threads");
  // Only the open tab's content is mounted, so a chat that is not shown does not keep rendering a stream.
  const noThreads = $derived(ws.threads.connection === "ready" && !ws.threads.threads.some(({ kind }) => ws.agentChat || kind === "comment"));
</script>

{#if ws.panelOpen}
  <aside class="panel dp-iteration z-chrome relative flex shrink-0 flex-col border-s border-line bg-surface" style:width="{ws.panelWidth}px" aria-label={ws.agentChat ? "Threads and chat" : "Comments"} data-theme={mode}>
    <div
      class="handle"
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize the panel"
      aria-valuemin={PANEL_MIN_WIDTH}
      aria-valuemax={PANEL_MAX_WIDTH}
      aria-valuenow={ws.panelWidth}
      use:resizeHandle={{ width: () => ws.panelWidth, resize: (width) => ws.setPanelWidth(width) }}
    ></div>

    <div class="actions">
      {#if ws.agentChat}<Button.Root size="sm" variant="secondary" title="Start a new chat (N)" onclick={() => ws.startThread("chat")}>
        <Button.Icon><Icon name="plus" /></Button.Icon>
        <Button.Label>New chat</Button.Label>
      </Button.Root>{/if}
      <IconButton label="Hide the panel" icon="x" onclick={() => ws.togglePanel()} />
    </div>

    <Tabs
      {tabs}
      size="sm"
      aria-label="Panel"
      bind:value={() => selectedTab, (value) => { ws.panelTab = value === "chat" ? "chat" : "threads"; }}
    >
      {#snippet panel(tab: ComposedTab)}
        {#if tab.value === selectedTab}
          {#if tab.value === "chat"}
            {#key ws.chatPlace}<ChatHost {ws} {mode} />{/key}
          {:else if noThreads}
            <div class="flex h-full flex-col items-start gap-3 p-4">
              <h2 class="m-0 text-sm font-semibold text-fg">{ws.agentChat ? "No threads yet" : "No comments yet"}</h2>
              {#if ws.agentChat}<p class="m-0 text-sm text-muted">
                A thread is a conversation with a local agent. Start a general chat, or comment on an element in a tile so the agent knows exactly what you mean.
              </p>{/if}
              <div class="flex flex-wrap gap-2">
                {#if ws.agentChat}<Button.Root size="sm" variant="primary" onclick={() => ws.startThread("chat")}><Button.Label>New chat</Button.Label></Button.Root>{/if}
                <Button.Root size="sm" variant="secondary" onclick={() => ws.setCommentMode(true)}>
                  <Button.Icon><Icon name="comment" /></Button.Icon>
                  <Button.Label>Comment on an element</Button.Label>
                </Button.Root>
              </div>
            </div>
          {:else}
            <ThreadListHost {ws} {mode} />
          {/if}
        {/if}
      {/snippet}
    </Tabs>
  </aside>
{/if}

<style>
  .panel {
    min-width: 0;
  }

  @media (max-width: 960px) {
    .panel { max-width: 42vw; }
  }

  .handle {
    position: absolute;
    inset-block: 0;
    inset-inline-start: calc(var(--uifn-space-1) * -1);
    width: var(--uifn-space-2);
    cursor: col-resize;
    touch-action: none;
  }

  .handle:hover,
  .handle:focus-visible {
    background: var(--uifn-color-accent-border);
  }

  .actions {
    position: absolute;
    inset-block-start: var(--uifn-space-2);
    inset-inline-end: var(--uifn-space-2);
    display: flex;
    align-items: center;
    gap: var(--uifn-space-1);
  }

  .panel :global([data-uifn-component="tabs"][data-uifn-part="root"]) {
    display: flex;
    min-height: 0;
    flex: 1;
    flex-direction: column;
  }

  .panel :global([data-uifn-component="tabs"][data-uifn-part="list"]) {
    flex: none;
    align-self: flex-start;
    margin: var(--uifn-space-2);
  }

  .panel :global([data-uifn-component="tabs"][data-uifn-part="content"]) {
    min-height: 0;
    flex: 1;
    padding: 0;
    border-block-start: 1px solid var(--uifn-color-border-default);
  }

  /* The panel has its own "Threads" tab and "New chat" button. */
  .panel :global(devroll-thread-list::part(head)) {
    display: none;
  }

  .panel :global([data-uifn-component="tabs"][data-uifn-part="content"][hidden]) {
    display: none;
  }
</style>
