<script lang="ts">
  import { Button } from "@uifn/components-svelte/button";
  import { untrack } from "svelte";
  import { TILE_SANDBOX, tileAddress } from "../lib/capture";
  import type { Workspace } from "../state/workspace.svelte";
  import IconButton from "../ui/IconButton.svelte";
  import { variantTile, widthsFor, type FramePlan } from "./layout";

  let { ws, plan }: { ws: Workspace; plan: FramePlan } = $props();

  const origin = $derived(ws.project.info?.devServerOrigin);
  const slot = $derived(plan.variantSlot);
  const base = $derived(plan.rows[0]?.[0]);
  const widths = $derived(widthsFor(ws.project.layout, plan.sourceId));
  const working = $derived(ws.threads.workingFrames.has(plan.sourceId));
  let picked = $state<number | null>(null);
  const width = $derived(picked !== null && widths.includes(picked) ? picked : widths.at(-1) ?? 1440);
  const columns = $derived(slot && base && origin ? slot.variants.map((variant) => {
    const spec = variantTile(base, slot, variant, width);
    return { variant, spec, src: tileAddress(spec, origin)?.src, standing: variant === slot.defaultVariant };
  }) : []);
  const height = $derived(Math.max(...columns.map(({ spec }) => ws.tiles.heights[spec.id] ?? 0), 0));
  let grid = $state<HTMLElement>();
  let stage = $state<HTMLElement>();
  let room = $state(0);
  const scale = $derived(Math.min(1, room / width));

  $effect(() => {
    stage?.focus({ preventScroll: true });
  });

  $effect(() => {
    const node = grid;
    if (!node) return;
    const measure = () => {
      const first = node.firstElementChild;
      room = first?.clientWidth ?? 0;
    };
    // A new column count also changes the column width at the same window size.
    void columns.length;
    untrack(measure);
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  });
</script>

{#if slot}
  <section bind:this={stage} tabindex="-1" class="stage" class:full={ws.fullView} aria-label="Compare the variants of {plan.frame?.name ?? plan.sourceId}">
    <header class="flex shrink-0 flex-wrap items-center gap-3">
      <h2 class="m-0 text-sm font-semibold text-fg">{plan.frame?.name}: <span class="tabular-nums">{slot.variants.length}</span> variants</h2>
      <div class="ms-auto flex flex-wrap items-center gap-1" role="group" aria-label="Width to compare at">
        {#each widths as each (each)}
          <Button.Root size="sm" variant={width === each ? "secondary" : "ghost"} aria-pressed={each === width} onclick={() => { picked = each; }}>
            <Button.Label>{each}</Button.Label>
          </Button.Root>
        {/each}
      </div>
      <IconButton label="Back to the canvas" icon="x" onclick={() => { ws.comparing = null; }} />
    </header>

    <div class="columns" bind:this={grid} style:grid-template-columns="repeat({columns.length}, minmax(240px, 1fr))">
      {#each columns as column (column.variant)}
        <article class="column">
          <header class="flex flex-wrap items-center gap-x-2 gap-y-1 pb-3">
            <strong class="text-sm font-semibold text-fg">{column.variant}</strong>
            {#if column.standing}<span class="text-xs text-muted">shown by default now</span>{/if}
            {#if ws.agentChat}<Button.Root
              size="sm"
              variant="secondary"
              class="ms-auto"
              aria-label="Pick {column.variant} as winner"
              disabled={working}
              onclick={() => ws.askChoice(plan, column.variant, column.spec)}
            ><Button.Label>Pick as winner</Button.Label></Button.Root>{/if}
          </header>
          <div class="page" style:height={height > 0 && scale > 0 ? `${height * scale}px` : "100%"}>
            {#if column.src && scale > 0}
              {#key column.src}
                <iframe
                  src={column.src}
                  title="{column.variant} at {width}"
                  style:width="{width}px"
                  style:height="{100 / scale}%"
                  style:transform="scale({scale})"
                  style:margin-inline-start="{Math.max(0, (room - width * scale) / 2)}px"
                  sandbox={TILE_SANDBOX}
                  referrerpolicy="no-referrer"
                ></iframe>
              {/key}
            {/if}
          </div>
        </article>
      {/each}
    </div>
  </section>
{/if}

<style>
  .stage {
    position: fixed;
    z-index: calc(var(--z-chrome) + 1);
    inset: calc(var(--uifn-space-1) * 11) 0 0;
    display: flex;
    flex-direction: column;
    gap: var(--uifn-space-4);
    padding: var(--uifn-space-4) var(--uifn-space-5) var(--uifn-space-5);
    background: var(--uifn-color-surface-canvas);
    outline: none;
  }

  .stage.full {
    inset: 0;
  }

  .columns {
    display: grid;
    min-height: 0;
    flex: 1;
    gap: var(--uifn-space-5);
    overflow: auto;
  }

  .column {
    display: flex;
    min-width: 0;
    min-height: 0;
    flex-direction: column;
  }

  .page {
    min-height: 0;
    flex: 0 1 auto;
    overflow: hidden;
    background: var(--uifn-color-surface-raised);
    box-shadow: 0 0 0 1px var(--uifn-color-border-default);
  }

  iframe {
    display: block;
    border: 0;
    transform-origin: 0 0;
  }
</style>
