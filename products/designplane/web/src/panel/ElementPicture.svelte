<script lang="ts">
  import type { Thread } from "@devroll/iteration";
  import type { Workspace } from "../state/workspace.svelte";
  import Icon from "../ui/Icon.svelte";

  let { ws, thread }: { ws: Workspace; thread: Thread } = $props();

  const attachment = $derived(thread.messages[0]?.attachments[0]?.id);
  let url = $state<string | null>(null);

  $effect(() => {
    const id = attachment;
    const threadId = thread.id;
    url = null;
    if (!id) return;
    let current = true;
    void ws.client.attachmentUrl(threadId, id).then((address) => {
      if (current) url = address;
    }, () => undefined);
    return () => { current = false; };
  });
</script>

<span class="picture">
  {#if url}<img src={url} alt="" />{:else}<Icon name="comment" />{/if}
</span>

<style>
  .picture {
    display: grid;
    width: 88px;
    height: 56px;
    flex: none;
    place-items: center;
    overflow: hidden;
    border-radius: var(--uifn-radius-sm);
    background: var(--uifn-color-surface-sunken);
    color: var(--uifn-color-text-muted);
  }

  img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    object-position: left top;
  }
</style>
