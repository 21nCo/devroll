<script lang="ts">
  import CompareBar from "./CompareBar.svelte";
  import CompareStack from "./CompareStack.svelte";
  import { isChanged, type ScreenshotPair, type ScreenshotsEvidence } from "./pair";

  let { pair, threshold, marked = $bindable(false), position = $bindable(50) }: {
    pair: ScreenshotPair;
    threshold?: ScreenshotsEvidence["threshold"];
    /** Mark changes: boxes around the changed areas on both images. */
    marked?: boolean;
    /** Percent of the width that shows the before image. */
    position?: number;
  } = $props();
  const boxes = $derived(marked && isChanged(pair.diff, threshold));
</script>

<div class="compare" data-compare="slider">
  <CompareBar diff={pair.diff} {threshold} {marked} onmark={(next) => (marked = next)} />
  <div class="ends xs muted" aria-hidden="true"><span>Before</span><span>After</span></div>
  <CompareStack {pair} {boxes} clip={position}>
    <div class="control">
      <span class="line" style:left="{position}%" data-divider></span>
      <input
        type="range" min="0" max="100" step="0.5" bind:value={position}
        aria-label="Divider between before and after" aria-valuetext="{Math.round(position)}% before"
      />
    </div>
  </CompareStack>
</div>

<style>
  .compare { display: grid; gap: 8px; min-width: 0; }
  .ends { display: flex; justify-content: space-between; }
  .control { --thumb: 24px; position: absolute; inset: 0; overflow: hidden; }
  .control:has(:focus-visible) { outline: 2px solid var(--dp-accent); outline-offset: 2px; }
  .line { position: absolute; inset-block: 0; width: 2px; margin-left: -1px; background: var(--dp-accent); }
  /* The middle of a range's thumb stops half a thumb from each end, so the range is one thumb wider than the images. */
  input {
    position: absolute; top: 0; left: calc(var(--thumb) / -2); width: calc(100% + var(--thumb)); height: 100%; margin: 0;
    appearance: none; background: transparent; outline: 0; cursor: ew-resize; touch-action: pan-y;
  }
  input::-webkit-slider-runnable-track { height: 100%; background: transparent; }
  input::-webkit-slider-thumb { appearance: none; width: var(--thumb); height: 100%; background: transparent; }
  input::-moz-range-track { height: 100%; background: transparent; }
  input::-moz-range-thumb { width: var(--thumb); height: 100%; border: 0; border-radius: 0; background: transparent; }
</style>
