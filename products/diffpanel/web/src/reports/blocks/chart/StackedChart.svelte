<script lang="ts">
  import { colour, columnWidths, fmt, place, repeats, stackColumns, stripes, sum, type ChartOf } from "./model";

  // One column per category: positive parts stacked up from zero, negative parts down, the signed total above.
  let { chart }: { chart: ChartOf<"stacked"> } = $props();
  const uid = $props.id();
  const H = 150, TOP = 18, BOTTOM = 20, BAR = 28;
  const stack = $derived(stackColumns(chart));
  const y = (value: number) => TOP + place(value, stack.max, stack.min) * (H - TOP - BOTTOM);
  const widths = $derived(columnWidths(stack.columns));
  const W = $derived(widths.reduce((total, width) => total + width, 0));
  const centres = $derived.by(() => {
    let left = 0;
    return widths.map((width) => (left += width) - width / 2);
  });
  const repeat = $derived(repeats(chart.series));
  const fill = (si: number) => (repeat[si] ? `url(#${uid}-fill-${si})` : colour(chart.series[si]!.tone, si));
</script>

<!-- Drawn at its own size, so labels stay readable; the frame scrolls when it is wider. -->
<svg viewBox="0 0 {W} {H}" width={W} height={H} class="svg" aria-hidden="true">
  {#if repeat.some((count) => count > 0)}
    <defs>
      {#each chart.series as series, si (si)}
        {#if repeat[si]}
          {@const { size, angle } = stripes(repeat[si])}
          <pattern id="{uid}-fill-{si}" width={size} height={size} patternUnits="userSpaceOnUse" patternTransform="rotate({angle})">
            <rect width={size} height={size} fill={colour(series.tone, si)} />
            <rect width="2" height={size} class="stripe" />
          </pattern>
        {/if}
      {/each}
    </defs>
  {/if}
  <line x1="0" x2={W} y1={y(0)} y2={y(0)} class="base" />
  {#each stack.columns as column, index (index)}
    {#each column.parts as part (part.si)}
      {#if part.value !== 0}
        <rect x={centres[index]! - BAR / 2} y={y(Math.max(part.from, part.to))} width={BAR} height={Math.abs(y(part.from) - y(part.to))} fill={fill(part.si)}>
          <title>{column.category}, {part.label}: {fmt(part.value)}</title>
        </rect>
      {/if}
    {/each}
    <text x={centres[index]} y={y(column.up) - 5} class="total" text-anchor="middle">{fmt(column.total)}</text>
    <text x={centres[index]} y={H - 5} class="axis" text-anchor="middle">{column.category}</text>
  {/each}
</svg>
<div class="legend xs" aria-hidden="true">
  {#each chart.series as series, si (si)}
    <span>{#if repeat[si]}<svg class="sample" width="14" height="14"><rect width="14" height="14" rx="2" fill={fill(si)} /></svg>{:else}<i style:background={fill(si)}></i>{/if}{series.label} {fmt(sum(series.values))}</span>
  {/each}
</div>

<style>
  .svg { display: block; overflow: visible; }
  .base { stroke: var(--dp-border); stroke-width: 1; }
  .stripe { fill: var(--dp-card); }
  .total { font-size: 11px; fill: var(--dp-strong); font-variant-numeric: tabular-nums; }
  .axis { font-size: 10px; fill: var(--dp-muted); }
  .legend { display: flex; flex-wrap: wrap; gap: 4px 14px; margin-top: 6px; color: var(--dp-muted); }
  .legend span { display: inline-flex; align-items: center; gap: 5px; }
  .legend i { width: 9px; height: 9px; border-radius: 2px; }
  .sample { flex: none; }
</style>
