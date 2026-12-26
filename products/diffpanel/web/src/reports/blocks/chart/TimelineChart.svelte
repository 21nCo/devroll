<script lang="ts">
  import Icon from "../../../shell/Icon.svelte";
  import { runIcon, runLabel } from "../../model";
  import ReportLink from "../ReportLink.svelte";
  import { timelineAt, timelineInside, timelineTicks, type ChartOf } from "./model";

  // A day's runs: one row each, a pin at the run's time coloured by its status.
  let { chart, from }: { chart: ChartOf<"timeline">; from: string } = $props();
  const ticks = $derived(timelineTicks(chart));
</script>

<div class="runs">
  <div class="row head" aria-hidden="true">
    <span></span>
    <svg class="axis">
      {#each ticks as tick (tick.at)}<text x="{tick.at}%" y="12" text-anchor="middle">{tick.label}</text>{/each}
    </svg>
  </div>
  {#each chart.rows as run, index (index)}
    {@const outside = !timelineInside(chart, run.time)}
    <!-- A run outside the window sits at its nearer end, hollow and labelled, never at a time it did not run. -->
    <ReportLink link={run.link} {from} cls="row run s-{run.status}{outside ? ' outside' : ''}">
      <span class="xs trunc name" title={run.label}>{run.label}</span>
      <span class="track">
        <!-- Past the middle, the label sits left of the pin so it stays inside the frame. -->
        <span class="at" class:flip={timelineAt(chart, run.time) > 50} style:left="{timelineAt(chart, run.time)}%">
          <span class="pin"><Icon name={runIcon(run.status)} size={10} /></span>
          <span class="xs time">{run.time}{run.status === "success" ? "" : ` ${runLabel(run.status).toLowerCase()}`}{outside ? " · outside the window" : ""}</span>
        </span>
      </span>
    </ReportLink>
  {/each}
</div>

<style>
  .runs { display: grid; min-width: 560px; }
  .runs > :global(.row) { display: grid; grid-template-columns: minmax(90px, 170px) minmax(0, 1fr); gap: 10px; align-items: center; height: 24px; color: inherit; text-decoration: none; border-radius: 5px; }
  .runs > :global(a.row:hover) { background: var(--dp-hover); }
  .runs > :global(a.row:hover .name) { text-decoration: underline; }
  .head { height: 18px; }
  .axis { width: calc(100% - 90px); height: 16px; overflow: visible; }
  .axis text { font-size: 10px; fill: var(--dp-faint); }
  .track { position: relative; height: 100%; margin-right: 90px; }
  .track::before { content: ""; position: absolute; left: 0; right: -90px; top: 50%; border-top: 1px dashed var(--dp-border); }
  .name { color: var(--dp-strong); }
  .at { position: absolute; top: 50%; margin-top: -8px; display: inline-flex; align-items: center; gap: 5px; transform: translateX(-8px); white-space: nowrap; }
  .at.flip { flex-direction: row-reverse; transform: translateX(calc(8px - 100%)); }
  .pin { --fill: var(--dp-ok); display: grid; place-items: center; width: 16px; height: 16px; border-radius: 50%; color: var(--dp-on-fill); background: var(--fill); }
  .runs > :global(.s-partial .pin) { --fill: var(--dp-warn); }
  .runs > :global(.s-failed .pin) { --fill: var(--dp-danger); }
  .runs > :global(.s-held .pin) { --fill: var(--dp-later); }
  .time { color: var(--dp-muted); }
  .runs > :global(.outside .pin) { color: var(--fill); background: var(--dp-card); box-shadow: inset 0 0 0 1.5px var(--fill); }
</style>
