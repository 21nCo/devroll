<script lang="ts">
  import { colour, fmt, lineLeft, lineRange, type ChartOf } from "./model";

  let { chart }: { chart: ChartOf<"line"> } = $props();
  const W = 560, H = 160, RIGHT = 16, TOP = 12, BOTTOM = 24;
  const range = $derived(lineRange(chart));
  const grid = $derived([range.min, (range.min + range.max) / 2, range.max]);
  const left = $derived(lineLeft(grid));
  const x = (index: number) => (chart.x.length < 2 ? (left + W - RIGHT) / 2 : left + (index * (W - left - RIGHT)) / (chart.x.length - 1));
  const y = (value: number) => H - BOTTOM - ((value - range.min) / (range.max - range.min)) * (H - TOP - BOTTOM);
  const path = (values: readonly number[]) => values.map((value, index) => `${index ? "L" : "M"}${x(index).toFixed(1)},${y(value).toFixed(1)}`).join(" ");
  // The end labels align inward, so a long one stays inside the drawing.
  const anchor = (index: number) => (chart.x.length < 2 ? "middle" : index === 0 ? "start" : index === chart.x.length - 1 ? "end" : "middle");
</script>

<svg viewBox="0 0 {W} {H}" class="svg" aria-hidden="true">
  {#each grid as value, index (index)}
    <line x1={left} x2={W - RIGHT} y1={y(value)} y2={y(value)} class="grid" />
    <text x={left - 6} y={y(value) + 3} class="axis" text-anchor="end">{fmt(value)}</text>
  {/each}
  {#each chart.x as label, index (index)}<text x={x(index)} y={H - 6} class="axis" text-anchor={anchor(index)}>{label}</text>{/each}
  {#each chart.series as series, si (si)}
    <path d={path(series.values)} fill="none" stroke={colour(series.tone, si)} stroke-width="2" stroke-linejoin="round" />
    {#each series.values as value, index (index)}
      <circle cx={x(index)} cy={y(value)} r="2.6" fill={colour(series.tone, si)}><title>{series.label}, {chart.x[index]}: {fmt(value)}</title></circle>
    {/each}
  {/each}
</svg>
<div class="legend xs" aria-hidden="true">
  {#each chart.series as series, si (si)}<span><i style:background={colour(series.tone, si)}></i>{series.label}</span>{/each}
</div>

<style>
  .svg { width: 100%; min-width: 320px; height: auto; display: block; }
  .grid { stroke: var(--dp-border); stroke-width: 1; }
  .axis { font-size: 10px; fill: var(--dp-muted); }
  .legend { display: flex; flex-wrap: wrap; gap: 4px 14px; margin-top: 6px; color: var(--dp-muted); }
  .legend span { display: inline-flex; align-items: center; gap: 5px; }
  .legend i { width: 9px; height: 9px; border-radius: 2px; }
</style>
