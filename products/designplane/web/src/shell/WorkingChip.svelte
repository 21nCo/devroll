<script lang="ts">
  import { Menu, type ComposedItem } from "@uifn/components-svelte/composed";
  import type { Workspace } from "../state/workspace.svelte";
  import Icon from "../ui/Icon.svelte";

  let { ws }: { ws: Workspace } = $props();

  const active = $derived(new Set(ws.threads.working.map(({ id }) => id)));
  const working = $derived(ws.threads.threads
    .filter((thread) => active.has(thread.id) || (thread.status === "working" && thread.claim !== null))
    .map((thread) => ({ thread, name: ws.threads.holder(thread)?.name ?? "Agent" })));
  const names = $derived([...new Set(working.map(({ name }) => name))]);
  const items: ComposedItem[] = $derived(working.map(({ thread, name }) => ({
    value: thread.id, label: `${name}: ${thread.title || (thread.kind === "comment" ? "Comment" : "Chat")}`,
  })));
</script>

{#if items.length > 0}
  <div role="status">
    <Menu {items} size="sm" variant="secondary" aria-label="Threads an agent is working on" onSelect={(threadId: string) => ws.openThread(threadId)}>
      {#snippet trigger()}
        <Icon name="spinner" spin />
        <span class="max-w-36 truncate max-lg:sr-only">{names.length === 1 ? `${names[0]} working` : "Agents working"}</span>
        <span class="tabular-nums">{items.length}</span>
      {/snippet}
    </Menu>
  </div>
{/if}
