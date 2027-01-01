<script lang="ts">
  import ReportLink from "../ReportLink.svelte";
  import { chartRows, scaleEnd, type DrawnChart } from "./model";
  import { linkAt } from "./spec";

  // A chart's values as a list with its links: folded under the drawing, or in its place below a line that says why.
  let { block, from, folded = false, reason = "This chart could not be drawn. These are its values." }: {
    block: DrawnChart;
    from: string;
    folded?: boolean;
    reason?: string;
  } = $props();
  /** In these each row is one label and one value. */
  const pairs = $derived(block.kind === "bar" || block.kind === "pie" || block.kind === "donut");
  /** Bars have no number axis that shows where the scale ends. */
  const end = $derived(block.kind === "bar" ? scaleEnd(block) : undefined);
</script>

{#snippet list()}
  <ul class="values xs" class:pairs>
    {#each chartRows(block) as { label, value, mark }, index (index)}
      <li><ReportLink link={mark && linkAt(block, mark.seriesIndex, mark.dataIndex)} {from} cls="value-row"><span class="name">{label}{#if value !== undefined}<span class="colon">{": "}</span>{/if}</span>{#if value !== undefined}<span class="value">{value}</span>{/if}</ReportLink></li>
    {/each}
  </ul>
{/snippet}

{#if folded}
  {#if end}<p class="line xs muted">{end}</p>{/if}
  <details class="xs">
    <summary>Values</summary>
    {@render list()}
  </details>
{:else}
  <p class="line reason xs muted">{reason}</p>
  {@render list()}
{/if}

<style>
  .line { margin: 8px 0 0; overflow-wrap: anywhere; }
  .reason { margin: 0 0 8px; }
  /* A chart wider than its frame scrolls over its values. */
  details { position: sticky; left: 0; margin-top: 8px; }
  summary { width: fit-content; color: var(--dp-muted); cursor: pointer; }
  summary:hover { color: var(--dp-strong); }
  details .values { margin-top: 6px; }
  .values { display: grid; gap: 6px; margin: 0; padding: 0; list-style: none; }
  .values li { min-width: 0; overflow-wrap: anywhere; }
  .value { color: var(--dp-strong); font-variant-numeric: tabular-nums; }
  .pairs :global(.value-row) { display: flex; justify-content: space-between; gap: 16px; }
  .pairs .name { min-width: 0; }
  .pairs .value { flex: none; max-width: 60%; text-align: right; }
  /* The gap between the columns separates the two; the colon stays for readers of the text. */
  .pairs .colon { opacity: 0; }
</style>
