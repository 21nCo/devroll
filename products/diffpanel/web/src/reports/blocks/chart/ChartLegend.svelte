<script lang="ts">
  import type { LegendEntry } from "./spec";

  // The names of a chart's series or slices beside their marks. In the page each is a button that hides or shows its
  // series; an export has no script, and a single series cannot be hidden, so there they are plain text.
  let { entries, on = [], last, toggle }: {
    entries: readonly LegendEntry[];
    /** Whether each entry is shown. */
    on?: readonly boolean[];
    /** The entry that cannot be hidden now. */
    last?: number | undefined;
    toggle?: ((index: number) => void) | undefined;
  } = $props();
  const uid = $props.id();

  // The dashes, stripes and shapes ChartFn draws for each pattern.
  const DASHES: Record<LegendEntry["pattern"], string | undefined> = { solid: undefined, dashed: "6 4", dotted: "1.5 3", "dash-dot": "8 3 2 3" };
  const STRIPES: Record<LegendEntry["pattern"], string | undefined> = {
    solid: undefined, dashed: "M1.5 5 5 1.5M1.5 8.5 8.5 1.5M5 8.5 8.5 5", dotted: "M2.5 3h1M6.5 3h1M2.5 7h1M6.5 7h1", "dash-dot": "M1.5 5 5 1.5M5 8.5 8.5 5M1.5 5 5 8.5M5 1.5 8.5 5",
  };
  const SHAPES: Record<LegendEntry["pattern"], string> = {
    solid: "M1 5A4 4 0 1 1 9 5 4 4 0 1 1 1 5Z", dashed: "M1.5 1.5H8.5V8.5H1.5Z", dotted: "M5 1 9 8.5H1Z", "dash-dot": "M5 .5 9.5 5 5 9.5 .5 5Z",
  };
</script>

{#snippet content(entry: LegendEntry, on: boolean)}
  {#if entry.mark === "line"}
    <svg width="20" height="10" aria-hidden="true" data-pattern={entry.pattern} style:color={entry.colour}>
      {#if on}<line x1="0" x2="20" y1="5" y2="5" stroke="currentColor" stroke-width="1.5" stroke-dasharray={DASHES[entry.pattern]} />
      {:else}<rect x="0.5" y="3" width="19" height="4" rx="2" fill="none" stroke="currentColor" />{/if}
    </svg>
  {:else}
    <svg width="10" height="10" aria-hidden="true" data-pattern={entry.pattern} style:color={entry.colour}>
      {#if entry.mark === "point"}<path d={SHAPES[entry.pattern]} fill={on ? "currentColor" : "none"} stroke="currentColor" />
      {:else}
        <rect x="0.5" y="0.5" width="9" height="9" rx="2" fill={on ? "currentColor" : "none"} fill-opacity={entry.mark === "area" ? 0.15 : undefined} stroke="currentColor" />
        {#if on && STRIPES[entry.pattern]}<path class="stripes" class:weak={entry.mark === "area"} d={STRIPES[entry.pattern]} fill="none" stroke-width="1.5" />{/if}
      {/if}
    </svg>
  {/if}
  <span class="name">{entry.label}</span>{#if entry.sum !== undefined}<span class="sum">{entry.sum}</span>{/if}
{/snippet}

{#if entries.length > 0}
  {#if toggle}
    <div class="legend xs" role="group" aria-label="Shown in the chart">
      {#each entries as entry, index (index)}
        <button type="button" class="entry" aria-pressed={on[index]} aria-disabled={index === last ? "true" : undefined} aria-describedby={index === last ? `${uid}-hint` : undefined} onclick={() => toggle(index)}>
          {@render content(entry, on[index]!)}
        </button>
      {/each}
      {#if last !== undefined}<span class="hint muted" id="{uid}-hint">At least one stays visible.</span>{/if}
    </div>
  {:else}
    <div class="legend plain xs">
      {#each entries as entry, index (index)}<span class="entry">{@render content(entry, true)}</span>{/each}
    </div>
  {/if}
{/if}

<style>
  /* A chart wider than its frame scrolls under its legend. */
  .legend { position: sticky; left: 0; display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
  .plain { gap: 4px 14px; }
  .entry { display: inline-flex; align-items: center; gap: 6px; min-width: 0; max-width: 100%; color: var(--dp-fg); text-align: left; }
  .entry svg { flex: none; }
  .name { min-width: 0; overflow-wrap: anywhere; }
  .sum { color: var(--dp-strong); font-variant-numeric: tabular-nums; }
  .hint { align-self: center; }
  .stripes { stroke: var(--dp-card); stroke-opacity: .6; }
  /* As on the drawing: a weak fill with stripes in the series' own colour. */
  .stripes.weak { stroke: currentColor; stroke-opacity: .45; }
  button { padding: 2px 8px; border: 1px solid var(--dp-border-strong); border-radius: 6px; background: var(--dp-sunken); cursor: pointer; }
  button:hover { background: var(--dp-hover); }
  button:focus-visible { outline-offset: 1px; }
  button[aria-pressed="false"] { border-color: var(--dp-border); background: transparent; }
  button[aria-pressed="false"], button[aria-pressed="false"] .sum { color: var(--dp-muted); }
  button[aria-disabled="true"] { cursor: default; }
</style>
