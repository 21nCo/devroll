<script lang="ts">
  import { Button } from "@uifn/components-svelte/button";
  import type { Workspace } from "../state/workspace.svelte";
  import Icon from "../ui/Icon.svelte";
  import IconButton from "../ui/IconButton.svelte";
  import Kbd from "../ui/Kbd.svelte";
  import PageSwitch from "./PageSwitch.svelte";
  import SwitchHeader from "./SwitchHeader.svelte";

  let { ws }: { ws: Workspace } = $props();

  const visit = $derived(ws.fullVisit);
  const width = $derived(ws.layout.tiles[0]?.spec.width ?? 0);
  const screen = $derived(visit && ws.fullScreen(visit));
  const frame = $derived(visit && ws.plan.flatMap(({ frames }) => frames).find(({ sourceId }) => sourceId === visit.sourceId));
  const back = $derived(ws.fullNeighbor(-1));
  const forward = $derived(ws.fullNeighbor(1));
</script>

{#if visit}
  <div class="bar" role="group" aria-label="Full width">
    <Button.Root size="sm" variant="ghost" onclick={() => ws.closeFullWidth()}>
      <Button.Icon><Icon name="expand" /></Button.Icon>
      <Button.Label>Canvas</Button.Label>
      <Kbd keys={["Esc"]} />
    </Button.Root>
    <div class="history">
      <IconButton label={back ? `Back to ${back.path ?? back.title}` : "Back"} icon="arrowLeft" disabled={!back} onclick={() => ws.goFull(-1)} />
      <IconButton label={forward ? `Forward to ${forward.path ?? forward.title}` : "Forward"} icon="arrowRight" disabled={!forward} onclick={() => ws.goFull(1)} />
    </div>
    <h2>{visit.title}{#if visit.path && visit.path !== visit.title}<code>{visit.path}</code>{/if}</h2>
    <div class="modes">
      {#if screen}
        <PageSwitch view={visit.view} select={(view) => ws.setPageView(screen, view)} />
      {:else if frame?.variantSlot}
        <SwitchHeader {ws} plan={frame} />
      {/if}
      <span class="width" class:short={width < 1000}>{width} px</span>
    </div>
  </div>
{/if}

<style>
  .bar {
    display: flex;
    min-height: calc(var(--uifn-space-1) * 11);
    flex-wrap: wrap;
    align-items: center;
    padding: var(--uifn-space-1) var(--uifn-space-3) var(--uifn-space-1) var(--uifn-space-1);
    border-block-end: 1px solid var(--uifn-color-border-default);
    background: var(--uifn-color-surface-depth-1);
    gap: var(--uifn-space-2);
  }

  .history,
  .modes {
    display: flex;
    flex: none;
    align-items: center;
    gap: var(--uifn-space-1);
  }

  .modes {
    margin-inline-start: auto;
  }

  h2 {
    flex: 1 1 8rem;
    min-width: 0;
    overflow: hidden;
    margin: 0;
    text-overflow: ellipsis;
    font-size: var(--uifn-typography-size-sm);
    font-weight: var(--uifn-typography-weight-semibold);
    white-space: nowrap;
  }

  code,
  .width {
    color: var(--uifn-color-text-muted);
    font-size: var(--uifn-typography-size-xs);
    font-weight: normal;
  }

  .width {
    font-variant-numeric: tabular-nums;
  }

  /* Room at the end of the bar for a fourth digit (one digit is 0.6em wide), so what stands before the number stays where it is. */
  .width.short {
    margin-inline-end: 0.6em;
  }

  code {
    margin-inline-start: var(--uifn-space-2);
  }

  @media (max-width: 820px) {
    .width {
      display: none;
    }
  }
</style>
