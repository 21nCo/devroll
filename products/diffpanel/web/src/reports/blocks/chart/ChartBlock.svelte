<script lang="ts">
  import Icon from "../../../shell/Icon.svelte";
  import type { IconName } from "../../../shell/icons";
  import { anchorId } from "../../model";
  import BarChart from "./BarChart.svelte";
  import GraphChart from "./GraphChart.svelte";
  import LineChart from "./LineChart.svelte";
  import { chartText, hasData, timelineWindow, type ChartBlock } from "./model";
  import StackedChart from "./StackedChart.svelte";
  import TimelineChart from "./TimelineChart.svelte";

  // A chart block: its title, the drawing (SVG, no chart library, so an HTML export stays self-contained) and a
  // text alternative listing every value.
  let { block, from }: { block: ChartBlock; from: string } = $props();
  const uid = $props.id();
  const ICONS: Record<ChartBlock["kind"], IconName> = { bar: "report", line: "pulse", stacked: "report", timeline: "later", graph: "diff" };
  const lines = $derived(chartText(block));
</script>

<figure
  class="chart"
  id={block.id === undefined ? undefined : anchorId(from, block.id)}
  data-block="chart"
  data-chart={block.kind}
  aria-labelledby="{uid}-title"
  aria-describedby="{uid}-values"
>
  <figcaption class="label xs">
    <Icon name={ICONS[block.kind]} size={14} />
    <span id="{uid}-title" class="title">{block.title}</span>
    {#if block.kind === "timeline" && block.day}<span class="muted">{block.day}</span>{/if}
  </figcaption>
  <!-- svelte-ignore a11y_no_noninteractive_tabindex (a scrolling block takes focus so keyboard users can scroll it) -->
  <div class="frame" tabindex="0" role="region" aria-label="{block.title} (chart{block.kind === 'timeline' ? `, ${timelineWindow(block)}` : ''})">
    {#if !hasData(block)}
      <p class="xs muted">No data.</p>
    {:else if block.kind === "bar"}
      <BarChart chart={block} {from} />
    {:else if block.kind === "line"}
      <LineChart chart={block} />
    {:else if block.kind === "stacked"}
      <StackedChart chart={block} />
    {:else if block.kind === "timeline"}
      <TimelineChart chart={block} {from} />
    {:else}
      <GraphChart chart={block} {from} />
    {/if}
  </div>
  {#if block.note}<p class="xs muted note">{block.note}</p>{/if}
  <ol hidden id="{uid}-values">
    {#each lines as line, index (index)}<li>{line}</li>{/each}
  </ol>
</figure>

<style>
  .chart { display: grid; gap: 6px; min-width: 0; margin: 0; scroll-margin-top: 80px; }
  .label { display: flex; align-items: center; gap: 6px; font-weight: 500; color: var(--dp-strong); min-width: 0; }
  .label :global(svg) { flex: none; color: var(--dp-muted); }
  .label .muted { font-weight: 400; }
  .title { overflow-wrap: anywhere; }
  .frame:focus-visible { outline: 2px solid var(--dp-accent); outline-offset: 2px; }
  .frame { padding: 10px 12px; border: 1px solid var(--dp-border); border-radius: var(--dp-radius); background: var(--dp-card); overflow-x: auto; }
  .note { margin: 0; overflow-wrap: anywhere; }
</style>
