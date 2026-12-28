<script lang="ts">
  import Icon from "../../../shell/Icon.svelte";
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
  <span class="chip" class:accent={changed} class:ok={!changed} data-compare-summary>{#if !changed}<Icon name="check" size={11} />{/if}{compareSummary(diff, threshold)}</span>
  {#if onmark}
    <button type="button" class="btn ghost sm mark" aria-pressed={changed && marked === true} disabled={!changed} onclick={() => onmark(!marked)}>
      <Icon name="diffImage" size={12} /> Mark changes
    </button>
  {/if}
</div>

<style>
  .bar { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 4px 8px; min-height: 26px; }
  .btn[aria-pressed="true"] { background: var(--dp-hover); color: var(--dp-strong); }
</style>
