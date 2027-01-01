<script lang="ts">
  import { getRenderContext } from "../../model";
  import { CHART_PATIENCE } from "./bar-layout";
  import ChartCanvas from "./ChartCanvas.svelte";
  import ChartLegend from "./ChartLegend.svelte";
  import ChartValues from "./ChartValues.svelte";
  import { legendOf, showsData, type DrawnChart } from "./spec";

  // A chart in the page with its legend, which hides and shows series. Its values take its place when it cannot be
  // drawn, and until it is drawn when that takes long.
  let { block, from }: { block: DrawnChart; from: string } = $props();
  const context = getRenderContext();
  // svelte-ignore state_referenced_locally (a chart with other content is a new component)
  let phase = $state<"waiting" | "late" | "drawn" | "failed">((block.kind === "bar" && context.barLayoutMissing) || "waiting");
  // svelte-ignore state_referenced_locally (a chart with other content is a new component)
  let on = $state.raw<readonly boolean[]>(block.series.map(() => true));

  const shown = $derived(block.series.flatMap((_, index) => (on[index] ? [index] : [])));
  /** The last series or slice with something to show stays. */
  const last = $derived.by(() => {
    const full = shown.filter((index) => showsData(block, [index]));
    return full.length === 1 ? full[0] : undefined;
  });

  const toggle = (index: number) => {
    if (index !== last) on = on.map((is, other) => (other === index ? !is : is));
  };

  $effect(() => {
    const timer = setTimeout(() => { if (phase === "waiting") phase = "late"; }, CHART_PATIENCE);
    return () => clearTimeout(timer);
  });
</script>

{#if phase === "failed"}
  <ChartValues {block} {from} />
{:else}
  <ChartCanvas {block} {from} {shown} {phase} ondraw={() => (phase = "drawn")} onfail={() => (phase = "failed")}>
    {#snippet details()}
      <div class="chart-details" class:late={phase === "late"} inert={phase === "late"}>
        <ChartLegend entries={legendOf(block)} {on} {last} toggle={block.series.length > 1 ? toggle : undefined} />
        <ChartValues {block} {from} folded />
      </div>
    {/snippet}
  </ChartCanvas>
{/if}

<style>
  .chart-details { display: contents; }
  .late { visibility: hidden; }
</style>
