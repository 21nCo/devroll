<script lang="ts">
  import { compareSummary, isChanged, type PairDiff, type ScreenshotsEvidence } from "./pair";

  let { diff, threshold, marked, onmark }: {
    diff: PairDiff;
    threshold?: ScreenshotsEvidence["threshold"];
    marked?: boolean;
    /** Shows the Mark changes button; left out in a mode that always marks them. */
    onmark?: (marked: boolean) => void;
  } = $props();
  const changed = $derived(isChanged(diff, threshold));
</script>

<div class="bar xs">
  <span class="summary" class:changed data-compare-summary>{compareSummary(diff, threshold)}</span>
  {#if onmark}
    <button type="button" class="btn ghost sm" aria-pressed={changed && marked === true} disabled={!changed} onclick={() => onmark(!marked)}>
      Mark changes
    </button>
  {/if}
</div>

<style>
  .bar { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 4px 8px; min-height: 26px; }
  .summary { color: var(--dp-muted); }
  .summary.changed { color: var(--dp-strong); }
  .btn[aria-pressed="true"] { background: var(--dp-hover); color: var(--dp-strong); }
</style>
