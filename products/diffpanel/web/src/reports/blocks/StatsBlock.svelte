<script lang="ts">
  import Icon from "../../shell/Icon.svelte";
  import { anchorId, directionIcon, directionWord, goodness, type StatsBlock } from "../model";
  import ReportLink from "./ReportLink.svelte";

  let { block, from }: { block: StatsBlock; from: string } = $props();
</script>

<div class="tiles" id={block.id === undefined ? undefined : anchorId(from, block.id)} data-block="stats">
  {#each block.items as stat, index (index)}
    <ReportLink link={stat.link} {from} cls="tile tone-{stat.tone ?? 'none'}">
      <span class="xs muted label">{stat.label}</span>
      <span class="value">{stat.value}</span>
      {#if stat.delta}
        <span class="delta xs {goodness(stat.delta.good)}"><Icon name={directionIcon(stat.delta.dir)} size={11} label={directionWord(stat.delta.dir)} /> {stat.delta.text}</span>
      {/if}
      {#if stat.note}<span class="xs faint">{stat.note}</span>{/if}
    </ReportLink>
  {/each}
</div>

<style>
  .tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); border: 1px solid var(--dp-border); border-radius: 10px; background: var(--dp-card); overflow: hidden; }
  .tiles > :global(.tile) { display: grid; gap: 3px; align-content: start; padding: 11px 14px; border-left: 1px solid var(--dp-border); color: inherit; text-decoration: none; min-width: 0; overflow-wrap: anywhere; }
  .tiles > :global(.tile:first-child) { border-left: 0; }
  .tiles > :global(a.tile:hover) { background: var(--dp-hover); }
  /* The grid clips overflow, so the focus ring sits inside the tile. */
  .tiles > :global(a.tile:focus-visible) { outline: 2px solid var(--dp-accent); outline-offset: -2px; }
  .tiles > :global(.tone-warn) { box-shadow: inset 0 3px 0 var(--dp-warn); }
  .tiles > :global(.tone-danger) { box-shadow: inset 0 3px 0 var(--dp-danger); }
  .tiles > :global(.tone-ok) { box-shadow: inset 0 3px 0 var(--dp-ok); }
  .tiles > :global(.tone-info) { box-shadow: inset 0 3px 0 var(--dp-info-text); }
  .value { font-size: 22px; line-height: 1.15; color: var(--dp-strong); font-variant-numeric: tabular-nums; letter-spacing: -.01em; }
  .delta { display: inline-flex; align-items: center; gap: 3px; }
  .good { color: var(--dp-ok-text); }
  .bad { color: var(--dp-danger-text); }
  .neutral { color: var(--dp-muted); }
</style>
