<script lang="ts">
  import { colour, dash, extent, fmt, labelAnchor, lineLabels, lineLeft, lineRange, lineWidth, place, repeats, type ChartOf } from "./model";

  let { chart }: { chart: ChartOf<"line"> } = $props();
  const H = 160, RIGHT = 16, TOP = 12, BOTTOM = 24;
  const range = $derived(lineRange(chart));
  const grid = $derived([range.min, (range.min + range.max) / 2, range.max]);
  const left = $derived(lineLeft(grid));
  const W = $derived(lineWidth(chart.x, left + RIGHT));
  const x = $derived((index: number) => (chart.x.length < 2 ? (left + W - RIGHT) / 2 : left + (index * (W - left - RIGHT)) / (chart.x.length - 1)));
  const y = (value: number) => H - BOTTOM - place(value, range.min, range.max) * (H - TOP - BOTTOM);
  const points = (values: readonly number[]) => values.map((value, index) => `${index ? "L" : "M"}${x(index).toFixed(1)},${y(value).toFixed(1)}`).join(" ");
  const repeat = $derived(repeats(chart.series));
  // Once a colour repeats, the legend shows each series' line instead of a square of its colour.
  const dashed = $derived(repeat.some((count) => count > 0));
  const sample = $derived(Math.max(24, 14 + 5 * extent(repeat).max));
  // A single point has no line to dash, so it lies on the same sample of its line as in the legend.
  const path = $derived((values: readonly number[]) =>
    dashed && values.length === 1 ? `M${x(0) - sample / 2},${y(values[0]!).toFixed(1)} h${sample}` : points(values));
  // A dashed line's points are rings, and only where they leave its dashes room.
  const roomy = $derived(chart.x.length > 1 && x(1) - x(0) >= 14);
</script>

<!-- The 10-unit axis text stays at 9px or more; the frame scrolls when it is narrower. -->
<svg viewBox="0 0 {W} {H}" class="svg" style:min-width="{Math.ceil(W * 0.9)}px" aria-hidden="true">
  {#each grid as value, index (index)}
    <line x1={left} x2={W - RIGHT} y1={y(value)} y2={y(value)} class="grid" />
    <text x={left - 6} y={y(value) + 3} class="axis" text-anchor="end">{fmt(value)}</text>
  {/each}
  {#each lineLabels(chart.x, x) as index (index)}<text x={x(index)} y={H - 6} class="axis" text-anchor={labelAnchor(index, chart.x.length)}>{chart.x[index]}</text>{/each}
  {#each chart.series as series, si (si)}
    {@const stroke = colour(series.tone, si)}
    <path d={path(series.values)} fill="none" {stroke} stroke-width="2" stroke-linejoin="round" stroke-dasharray={dash(repeat[si]!)} />
    {#each series.values as value, index (index)}
      <circle cx={x(index)} cy={y(value)} r="2.6" fill={repeat[si] ? "transparent" : stroke} stroke={repeat[si] && roomy ? stroke : undefined}><title>{series.label}, {chart.x[index]}: {fmt(value)}</title></circle>
    {/each}
  {/each}
</svg>
<div class="legend xs" aria-hidden="true">
  {#each chart.series as series, si (si)}
    <span>
      {#if dashed}
        <svg class="sample" width={sample} height="9"><line x1="0" x2={sample} y1="4.5" y2="4.5" stroke={colour(series.tone, si)} stroke-width="2" stroke-dasharray={dash(repeat[si]!)} /></svg>
      {:else}<i style:background={colour(series.tone, si)}></i>{/if}{series.label}
    </span>
  {/each}
</div>

<style>
  .svg { width: 100%; height: auto; display: block; }
  .grid { stroke: var(--dp-border); stroke-width: 1; }
  .axis { font-size: 10px; fill: var(--dp-muted); }
  .legend { display: flex; flex-wrap: wrap; gap: 4px 14px; margin-top: 6px; color: var(--dp-muted); }
  .legend span { display: inline-flex; align-items: center; gap: 5px; }
  .legend i { width: 9px; height: 9px; border-radius: 2px; }
  .sample { flex: none; }
</style>
