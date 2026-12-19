<script lang="ts">
  import { colour, fmt, stackColumns, type ChartOf } from "./model";

  // One column per category: positive parts stacked up from zero, negative parts down, the signed total above.
  let { chart }: { chart: ChartOf<"stacked"> } = $props();
  const COL = 56, H = 150, TOP = 18, BOTTOM = 20, BAR = 28;
  const stack = $derived(stackColumns(chart));
  const range = $derived(stack.max - stack.min || 1);
  const y = (value: number) => TOP + ((stack.max - value) / range) * (H - TOP - BOTTOM);
  const W = $derived(Math.max(320, chart.categories.length * COL));
  const col = (index: number) => (W / chart.categories.length) * (index + 0.5);
</script>

<!-- Drawn at its own size, so labels stay readable; the frame scrolls when it is wider. -->
<svg viewBox="0 0 {W} {H}" width={W} height={H} class="svg" aria-hidden="true">
  <line x1="0" x2={W} y1={y(0)} y2={y(0)} class="base" />
  {#each stack.columns as column, index (index)}
    {#each column.parts as part (part.si)}
      {#if part.value !== 0}
        <rect x={col(index) - BAR / 2} y={y(Math.max(part.from, part.to))} width={BAR} height={Math.abs(y(part.from) - y(part.to))} fill={colour(chart.series[part.si]!.tone, part.si)}>
          <title>{column.category}, {part.label}: {fmt(part.value)}</title>
        </rect>
      {/if}
    {/each}
    <text x={col(index)} y={y(column.up) - 5} class="total" text-anchor="middle">{fmt(column.total)}</text>
    <text x={col(index)} y={H - 5} class="axis" text-anchor="middle">{column.category}</text>
  {/each}
</svg>
<div class="legend xs" aria-hidden="true">
  {#each chart.series as series, si (si)}
    <span><i style:background={colour(series.tone, si)}></i>{series.label} {fmt(series.values.reduce((total, value) => total + value, 0))}</span>
  {/each}
</div>

<style>
  .svg { display: block; overflow: visible; }
  .base { stroke: var(--dp-border); stroke-width: 1; }
  .total { font-size: 11px; fill: var(--dp-strong); font-variant-numeric: tabular-nums; }
  .axis { font-size: 10px; fill: var(--dp-muted); }
  .legend { display: flex; flex-wrap: wrap; gap: 4px 14px; margin-top: 6px; color: var(--dp-muted); }
  .legend span { display: inline-flex; align-items: center; gap: 5px; }
  .legend i { width: 9px; height: 9px; border-radius: 2px; }
</style>
