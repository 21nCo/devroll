<script lang="ts">
  import { threadTitle } from "@devroll/iteration/ui";
  import { Button } from "@uifn/components-svelte/button";
  import type { Workspace } from "../state/workspace.svelte";
  import Icon from "../ui/Icon.svelte";
  import ElementPicture from "./ElementPicture.svelte";

  let { ws, threads }: { ws: Workspace; threads: Workspace["earlierThreads"] } = $props();
  const stages = ["Needs your answer", "Working", "Not started", "Done"];
</script>

<section class="grid gap-1" aria-label="Earlier threads">
  <h3 class="m-0 px-2 text-xs font-semibold text-muted">Earlier</h3>
  {#each threads as { thread, frame, stage, holder } (thread.id)}
    <Button.Root variant="ghost" class="earlier-thread" onclick={() => ws.openThread(thread.id)}
      onpointerenter={() => { ws.hoveredThreadId = thread.id; }} onpointerleave={() => { ws.hoveredThreadId = null; }}>
      {#if thread.anchor?.target}<ElementPicture {ws} {thread} />{/if}
      <span class="grid min-w-0 flex-1 gap-1 text-start font-normal">
        <span class="line-clamp-2 text-sm {stage === 3 ? 'text-muted' : 'font-medium text-fg'}">{threadTitle(thread)}</span>
        <span class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
          <span class={["inline-flex items-center gap-1", stage === 0 && "text-accent-text"]}>{#if stage === 1}<Icon name="spinner" size={12} spin />{/if}{stages[stage]}</span>
          {#if frame}<span class="truncate">{frame}</span>{/if}
          {#if stage !== 2 && holder && holder.side !== ws.threads.recipient}
            <span class="inline-flex items-center gap-1 rounded-full bg-raised px-2 py-0.5 text-fg"><Icon name={holder.side === "outside" ? "terminal" : "robot"} size={12} />{holder.name ?? (holder.side === "outside" ? "Outside agent" : ws.threads.builtInName)}</span>
          {/if}
        </span>
      </span>
    </Button.Root>
  {/each}
</section>

<style>
  :global(.earlier-thread.uifn-button) {
    height: auto;
    min-height: 36px;
    justify-content: start;
    align-items: start;
    white-space: normal;
    padding: var(--uifn-space-2);
  }
</style>
