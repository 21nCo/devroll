<script lang="ts">
  import ReportLink from "../ReportLink.svelte";
  import { barScale, colour, fmt, type ChartOf } from "./model";

  // Bars on one signed scale; a dashed outline marks the previous period's value.
  let { chart, from }: { chart: ChartOf<"bar">; from: string } = $props();
  const scale = $derived(barScale(chart));
  const unit = $derived(chart.unit ? ` ${chart.unit}` : "");
</script>

<div class="bars">
  {#each chart.series as bar, index (index)}
    {@const fill = scale.span(bar.value)}
    {@const prev = bar.prev === undefined ? undefined : scale.span(bar.prev)}
    <ReportLink link={bar.link} {from} cls="bar">
      <span class="xs trunc name" title={bar.label}>{bar.label}</span>
      <svg class="track" aria-hidden="true">
        {#if fill.width > 0}<rect class="fill" x="{fill.x}%" y="0" height="100%" width="{fill.width}%" fill={colour(bar.tone, 0)} rx="3" />{/if}
        {#if prev && bar.prev !== undefined}
          <rect class="prev" x="{prev.x}%" y="0.5" height="9" width="{prev.width}%" rx="3"><title>Previously {fmt(bar.prev)}{unit}</title></rect>
        {/if}
        {#if scale.zero > 0}<line class="zero" x1="{scale.zero}%" x2="{scale.zero}%" y1="0" y2="100%" />{/if}
      </svg>
      <span class="xs value">{fmt(bar.value)}{unit}{#if bar.prev !== undefined}<span class="faint">{` · was ${fmt(bar.prev)}`}</span>{/if}</span>
    </ReportLink>
  {/each}
</div>

<style>
  .bars { display: grid; grid-template-columns: minmax(90px, 170px) minmax(80px, 1fr) auto; gap: 5px 10px; }
  .bars > :global(.bar) { display: grid; grid-template-columns: subgrid; grid-column: 1 / -1; align-items: center; color: inherit; text-decoration: none; border-radius: 5px; }
  .bars > :global(a.bar:hover) { background: var(--dp-hover); }
  .bars > :global(a.bar:hover .name) { text-decoration: underline; }
  .name { color: var(--dp-fg); }
  .track { width: 100%; height: 10px; border-radius: 3px; background: var(--dp-sunken); display: block; overflow: visible; }
  .fill { opacity: .85; }
  .prev { fill: none; stroke: var(--dp-border-strong); stroke-dasharray: 3 2; }
  .zero { stroke: var(--dp-muted); stroke-width: 1; }
  .value { font-variant-numeric: tabular-nums; color: var(--dp-strong); white-space: nowrap; }
</style>
