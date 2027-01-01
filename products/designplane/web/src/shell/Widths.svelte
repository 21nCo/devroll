<script lang="ts">
  import { DEFAULT_WIDTHS } from "@designplane/core";
  import { Button } from "@uifn/components-svelte/button";
  import type { Workspace } from "../state/workspace.svelte";

  let { ws }: { ws: Workspace } = $props();
  const active = $derived(ws.project.layout?.widths ?? [...DEFAULT_WIDTHS]);
  const all = $derived([...new Set([...DEFAULT_WIDTHS, ...active])].sort((a, b) => a - b));
</script>

<div class="flex min-w-[calc(4ch+2px)] max-w-[34vw] items-center gap-1 overflow-x-auto max-[460px]:snap-x max-[460px]:snap-mandatory" role="group" aria-label="Widths on the canvas">
  {#each all as width (width)}
    {@const on = active.includes(width)}
    <Button.Root size="sm" variant="ghost" class="width-toggle shrink-0 tabular-nums max-[460px]:w-full max-[460px]:snap-start max-[460px]:px-0" aria-pressed={on} aria-label="{width} pixels wide" disabled={on && active.length === 1} onclick={() => void ws.toggleWidth(width)}><Button.Label>{width}</Button.Label></Button.Root>
  {/each}
</div>

<style>
  div :global(.width-toggle[aria-pressed="true"]) {
    background: var(--uifn-color-accent-subtle);
    color: var(--uifn-color-accent-text);
    opacity: 1;
  }
</style>
