<script lang="ts">
  import { getContext } from "svelte";
  import Icon from "../../../shell/Icon.svelte";
  import type { IconName } from "../../../shell/icons";
  import { anchorId, getRenderContext, linkHref } from "../../model";
  import ChartLegend from "./ChartLegend.svelte";
  import ChartPicture from "./ChartPicture.svelte";
  import ChartValues from "./ChartValues.svelte";
  import DrawnChart from "./DrawnChart.svelte";
  import GraphChart from "./GraphChart.svelte";
  import { chartText, hasData, timelineWindow, type ChartBlock } from "./model";
  import { CHART_PICTURES, type DrawPictures } from "./pictures";
  import { BAR_OVERFLOW_REASON, canDraw, isDrawnChart, legendOf } from "./spec";
  import TimelineChart from "./TimelineChart.svelte";

  // A chart block: its title, the drawing and a list of every value. ChartFn draws in the page; an export gets finished
  // pictures from its renderer. When neither is possible, the list stands in place of the drawing.
  let { block, from }: { block: ChartBlock; from: string } = $props();
  const uid = $props.id();
  const ICONS: Record<ChartBlock["kind"], IconName> = {
    bar: "report", line: "pulse", stacked: "report", area: "pulse", pie: "report", donut: "report", scatter: "report", combined: "pulse",
    timeline: "later", graph: "diff",
  };
  /** The values of the kinds without a list of their own, for screen readers. */
  const lines = $derived(isDrawnChart(block) ? [] : chartText(block));
  const context = getRenderContext();
  const draw = getContext<DrawPictures | undefined>(CHART_PICTURES);
  const drawable = $derived(isDrawnChart(block) && hasData(block) && canDraw(block));
  const pictures = $derived(draw && drawable && isDrawnChart(block) ? draw(block, (link) => linkHref(link, context.reviewId, context.includes)) : undefined);
  // A new version of the report may bring the same chart in a new object, which must not reset what the reader has set.
  const content = $derived(JSON.stringify(block));
</script>

<figure
  class="chart"
  id={block.id === undefined ? undefined : anchorId(from, block.id)}
  data-block="chart"
  data-chart={block.kind}
  aria-labelledby="{uid}-title"
  aria-describedby={isDrawnChart(block) ? undefined : `${uid}-values`}
>
  <figcaption class="label xs">
    <Icon name={ICONS[block.kind]} size={14} />
    <span id="{uid}-title" class="title">{block.title}</span>
    {#if block.kind === "timeline" && block.day}<span class="muted">{block.day}</span>{/if}
  </figcaption>
  <!-- svelte-ignore a11y_no_noninteractive_tabindex (a scrolling block takes focus so keyboard users can scroll it) -->
  <div class="frame" tabindex="0" role="region" aria-label="{block.title} (chart{block.kind === 'timeline' ? `, ${timelineWindow(block)}` : ''})">
    {#if !hasData(block)}
      {#if (block.kind === "pie" || block.kind === "donut") && block.series.length > 0}
        <ChartValues {block} {from} reason="No data." />
      {:else}
        <p class="xs muted">No data.</p>
      {/if}
    {:else if block.kind === "timeline"}
      <TimelineChart chart={block} {from} />
    {:else if block.kind === "graph"}
      <GraphChart chart={block} {from} />
    {:else if pictures && pictures !== "too-tall"}
      <ChartPicture chart={pictures}>
        {#snippet details()}
          <ChartLegend entries={legendOf(block)} />
          <ChartValues {block} {from} folded />
        {/snippet}
        {#snippet values()}<ChartValues {block} {from} reason={BAR_OVERFLOW_REASON} />{/snippet}
      </ChartPicture>
    {:else if draw || !drawable}
      <ChartValues {block} {from} reason={pictures === "too-tall" ? BAR_OVERFLOW_REASON : undefined} />
    {:else}
      {#key content}<DrawnChart {block} {from} />{/key}
    {/if}
  </div>
  {#if block.note}<p class="xs muted note">{block.note}</p>{/if}
  {#if !isDrawnChart(block)}
    <ol hidden id="{uid}-values">
      {#each lines as line, index (index)}<li>{line}</li>{/each}
    </ol>
  {/if}
</figure>

<style>
  .chart { display: grid; align-content: start; gap: 6px; min-width: 0; margin: 0; scroll-margin-top: 80px; }
  .label { display: flex; align-items: center; gap: 6px; font-weight: 500; color: var(--dp-strong); min-width: 0; }
  .label :global(svg) { flex: none; color: var(--dp-muted); }
  .label .muted { font-weight: 400; }
  .title { overflow-wrap: anywhere; }
  .frame:focus-visible { outline: 2px solid var(--dp-accent); outline-offset: 2px; }
  .frame { padding: 10px 12px; border: 1px solid var(--dp-border); border-radius: var(--dp-radius); background: var(--dp-card); overflow-x: auto; }
  .note { margin: 0; overflow-wrap: anywhere; }
</style>
