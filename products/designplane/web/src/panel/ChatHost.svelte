<script lang="ts">
  import { tick } from "svelte";
  import { threadKindSchema } from "@devroll/iteration";
  import { threadTitle } from "@devroll/iteration/ui";
  import IconButton from "../ui/IconButton.svelte";
  import type { Workspace } from "../state/workspace.svelte";
  import type { ThemeMode } from "../theme/appearance";
  import { ASSET_STARTERS, assetOfSource } from "../places/ask";
  import { GONE } from "../places/comments";
  import EarlierComments from "./EarlierComments.svelte";
  import EarlierThreads from "./EarlierThreads.svelte";
  import { listen, setProperties } from "./elements";

  let { ws, mode }: { ws: Workspace; mode: ThemeMode } = $props();

  let element = $state<HTMLElement>();

  const thread = $derived(ws.threadId === null ? undefined : ws.threads.byId(ws.threadId));
  const route = $derived(ws.project.layout?.routes?.find(({ id }) => id === ws.chatPlace));
  const asset = $derived(assetOfSource(ws.project.places, ws.chatPlace));
  /** Without the picked element, what is written here is a message about the frame. */
  const kind = $derived(ws.threadId === null && ws.threadKind === "comment" && ws.pendingContext === null ? "chat" : ws.threadKind);
  const title = $derived(thread ? threadTitle(thread) : kind === "comment" ? "New comment"
    : asset ? `${asset.brand.name} ${asset.type.title}`
    : ws.chatPage?.title ?? ws.chatFrame?.name ?? (route?.title || route?.urlPath) ?? ws.chatPlace ?? "Whole project");
  const gone = $derived(thread && ws.gonePlaces.find(({ threads }) => threads.some(({ id }) => id === thread.id)));
  const earlier = $derived(ws.threadId === null && ws.pendingContext === null ? ws.earlierThreads : []);

  $effect(() => {
    setProperties(element, {
      agentRouting: true,
      outsideOnly: !ws.agentChat,
      client: ws.client,
      drafts: ws.chatDrafts(),
      threadId: ws.threadId,
      kind,
      anchor: kind === "chat" ? ws.chatAnchor : null,
      pendingContext: ws.pendingContext,
      pendingScreenshot: ws.pendingScreenshot,
    });
  });

  // A picture is changed in other ways than a page, for which the chat has its own first messages. The chat is made anew for each place.
  $effect(() => {
    if (asset && ws.agentChat) setProperties(element, { starters: earlier.length > 0 ? [] : ASSET_STARTERS });
  });

  // The chat can mount before Tabs has made its panel visible.
  $effect(() => {
    const chat = element as (HTMLElement & { focusComposer?: () => void }) | undefined;
    const context = ws.pendingContext;
    if (!chat || context === null) return;
    void tick().then(() => {
      if (chat.isConnected && element === chat && ws.pendingContext === context) chat.focusComposer?.();
    });
  });

  $effect(() => {
    if (!element) return;
    return listen(element, {
      "devroll-thread-created": (detail) => {
        const thread = typeof detail === "object" && detail !== null ? (detail as { thread?: { id?: unknown; kind?: unknown } }).thread : undefined;
        const kind = threadKindSchema.safeParse(thread?.kind);
        // The owner may have opened another thread meanwhile.
        if (typeof thread?.id === "string" && ws.threadId === null) ws.threadCreated({ id: thread.id, kind: kind.success ? kind.data : ws.threadKind });
      },
      "devroll-context-cleared": () => ws.clearPending(),
      "devroll-manage-agents": () => { ws.agentsOpen = true; },
    });
  });
</script>

{#if ws.commentDraft}<EarlierComments {ws} context={ws.commentDraft.context} />{/if}
<div class="h-full min-h-0 flex-col" class:flex={ws.commentDraft === null} hidden={ws.commentDraft !== null}>
  <div class="flex h-10 shrink-0 items-center gap-1 border-b border-line ps-1 pe-3">
    <IconButton label="Back to all threads" icon="arrowLeft" onclick={() => ws.showThreads()} />
    <h2 class="m-0 min-w-0 truncate text-sm font-medium text-fg" title={title}>{title}</h2>
    {#if !thread && ws.chatPage}<span class="text-xs text-muted">whole screen</span>{/if}
  </div>
  {#if gone}<p class="m-0 shrink-0 px-3 py-2 text-xs text-muted">{gone.name}. {GONE}</p>{/if}
  <devroll-chat bind:this={element} class="min-h-0 flex-1" data-theme={mode}>
    {#if earlier.length}<div slot="earlier"><EarlierThreads {ws} threads={earlier} /></div>{/if}
  </devroll-chat>
</div>
