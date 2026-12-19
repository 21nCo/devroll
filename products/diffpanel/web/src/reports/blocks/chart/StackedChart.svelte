<script lang="ts">
  import { colour, fmt, stackTotals, type ChartOf } from "./model";

  // One column per category, its series stacked from the bottom, with the total above.
  let { chart }: { chart: ChartOf<"stacked"> } = $props();
  const COL = 56, H = 150, TOP = 18, BOTTOM = 20, BAR = 28;
  const totals = $derived(stackTotals(chart));
  const max = $derived(Math.max(1, ...totals));
  const W = $derived(Math.max(320, chart.categories.length * COL));
  const col = (index: number) => (W / chart.categories.length) * (index + 0.5);
  const scale = (value: number) => (Math.max(0, value) / max) * (H - TOP - BOTTOM);
  /** Each series' segment in a category, bottom up. */
  const segments = (index: number) => {
    let base = H - BOTTOM;
    return chart.series.map((series, si) => {
      const height = scale(series.values[index]!);
      base -= height;
      return { y: base, height, fill: colour(series.tone, si), label: series.label, value: series.values[index]! };
    });
  };
</script>

<svg viewBox="0 0 {W} {H}" class="svg" style:max-width="{W}px" aria-hidden="true">
  <line x1="0" x2={W} y1={H - BOTTOM} y2={H - BOTTOM} class="base" />
  {#each chart.categories as category, index (index)}
    {#each segments(index) as part, si (si)}
      {#if part.height > 0}<rect x={col(index) - BAR / 2} y={part.y} width={BAR} height={part.height} fill={part.fill}><title>{category}, {part.label}: {fmt(part.value)}</title></rect>{/if}
    {/each}
    <text x={col(index)} y={H - BOTTOM - scale(totals[index]!) - 5} class="total" text-anchor="middle">{fmt(totals[index]!)}</text>
    <text x={col(index)} y={H - 5} class="axis" text-anchor="middle">{category}</text>
  {/each}
</svg>
<div class="legend xs" aria-hidden="true">
  {#each chart.series as series, si (si)}
    <span><i style:background={colour(series.tone, si)}></i>{series.label} {fmt(series.values.reduce((total, value) => total + value, 0))}</span>
  {/each}
</div>

<style>
  .svg { width: 100%; height: auto; display: block; }
  .base { stroke: var(--dp-border); stroke-width: 1; }
  .total { font-size: 11px; fill: var(--dp-strong); font-variant-numeric: tabular-nums; }
  .axis { font-size: 10px; fill: var(--dp-muted); }
  .legend { display: flex; flex-wrap: wrap; gap: 4px 14px; margin-top: 6px; color: var(--dp-muted); }
  .legend span { display: inline-flex; align-items: center; gap: 5px; }
  .legend i { width: 9px; height: 9px; border-radius: 2px; }
</style>
