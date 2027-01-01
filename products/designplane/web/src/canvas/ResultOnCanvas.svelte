<script lang="ts">
  import { Button } from "@uifn/components-svelte/button";
  import type { Workspace } from "../state/workspace.svelte";
  import { anchorFrameId, anchorTileId } from "./comment";
  import { hasCanvasResult } from "./result";
  import ResultActions from "./ResultActions.svelte";

  let { ws }: { ws: Workspace } = $props();

  const DOCK = 72;
  const EDGE = 12;
  let seen = $state.raw<ReadonlySet<string>>(new Set());
  const waiting = $derived(ws.threads.threads.filter((thread) => hasCanvasResult(thread, ws.threads.turns.get(thread.id))
    && !seen.has(thread.lastTurnId ?? "")));
  const thread = $derived(waiting.find(({ id }) => id === ws.threadId) ?? waiting[0] ?? null);
  const turnId = $derived(thread?.lastTurnId ?? null);
  const picture = $derived(turnId ? ws.turnPictures.get(turnId) : undefined);
  const frame = $derived(thread ? anchorFrameId(thread) : null);
  const tile = $derived(ws.tile(picture?.tileId ?? (thread ? anchorTileId(thread) : null))
    ?? ws.layout.tiles.filter(({ spec }) => spec.frameId === frame).at(-1));

  const box = $derived.by(() => {
    if (!tile) return null;
    const { x, y, zoom } = ws.canvas.view;
    return { left: x + tile.x * zoom, top: y + (tile.y + tile.headerHeight) * zoom, width: tile.width * zoom, height: tile.pageHeight * zoom };
  });
  const viewport = $derived(ws.canvas.viewport);
  const width = $derived(ws.fullView && ws.fullPanelOpen ? Math.max(0, viewport.width - ws.panelWidth - EDGE) : viewport.width);
  const inView = $derived(box !== null && box.left < width && box.left + box.width > 0 && box.top + box.height > 0 && box.top < viewport.height - DOCK);
  let barWidth = $state(0);
  let barHeight = $state(0);
  const top = $derived(box && inView ? Math.max(EDGE, Math.min(box.top + box.height + 8, viewport.height - barHeight - DOCK)) : EDGE);
  const left = $derived(box && inView ? Math.min(Math.max(EDGE, box.left), Math.max(EDGE, width - EDGE - barWidth)) : Math.max(EDGE, (width - barWidth) / 2));
  let before = $state(false);
  let beforeUrl = $state<string | null>(null);
  let message = $state("");

  $effect(() => {
    void turnId;
    before = false;
    message = "";
  });

  $effect(() => {
    const image = picture?.tileId === tile?.spec.id ? picture?.image : undefined;
    const url = image ? URL.createObjectURL(image) : null;
    beforeUrl = url;
    return () => { if (url) URL.revokeObjectURL(url); };
  });

  function close(id: string) {
    seen = new Set([...seen, id]);
  }
</script>

{#if thread && turnId && tile}
  <div class="z-canvas-hud pointer-events-none absolute inset-0 overflow-hidden" data-canvas-control>
    {#if box && inView}
      <div class="changed" class:before={before && beforeUrl !== null} style:left="{box.left}px" style:top="{box.top}px" style:width="{box.width}px" style:height="{box.height}px">
        {#if before && beforeUrl}<img src={beforeUrl} alt="{tile.spec.name} before the change" />{/if}
      </div>
    {/if}
    <section
      class="bar pointer-events-auto"
      aria-label="Review the change to {tile.spec.name}"
      bind:offsetWidth={barWidth}
      bind:offsetHeight={barHeight}
      style:left="{left}px"
      style:top="{top}px"
      style:max-width="{Math.max(0, width - EDGE * 2)}px"
    >
      <span class="px-1 text-sm text-fg"><strong class="font-semibold">{tile.spec.name}</strong> changed</span>
      {#if !inView}
        <Button.Root size="sm" variant="secondary" onclick={() => ws.reveal(tile.spec.sourceId, barHeight + DOCK)}><Button.Label>Show</Button.Label></Button.Root>
      {:else if beforeUrl}
        <span class="flex gap-1 rounded-lg bg-sunken p-1" role="group" aria-label="Show the tile">
          <Button.Root size="sm" variant={before ? "secondary" : "ghost"} aria-pressed={before} onclick={() => { before = true; }}><Button.Label>Before</Button.Label></Button.Root>
          <Button.Root size="sm" variant={!before ? "secondary" : "ghost"} aria-pressed={!before} onclick={() => { before = false; }}><Button.Label>Now</Button.Label></Button.Root>
        </span>
      {/if}
      <Button.Root size="sm" variant="secondary" onclick={() => ws.openThread(thread.id)}><Button.Label>Reply</Button.Label></Button.Root>
      {#key turnId}
        <ResultActions {ws} {thread} {close} bind:message />
      {/key}
      {#if message}<p class="m-0 basis-full px-1 text-xs text-fg" role="status">{message}</p>{/if}
    </section>
  </div>
{/if}

<style>
  .changed {
    position: absolute;
    overflow: hidden;
    box-shadow: 0 0 0 2px var(--uifn-color-accent-solid);
  }

  .changed.before {
    pointer-events: auto;
    background: var(--uifn-color-surface-sunken);
  }

  img {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: contain;
    object-position: center top;
  }

  .bar {
    position: absolute;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--uifn-space-1);
    padding: var(--uifn-space-1);
    border: 1px solid var(--uifn-color-border-default);
    border-radius: var(--uifn-radius-xl);
    background: var(--uifn-color-surface-raised);
    box-shadow: var(--uifn-elevation-shadow-lg);
  }
</style>
