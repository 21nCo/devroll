<script lang="ts">
  import { untrack } from "svelte";
  import Icon from "../../../shell/Icon.svelte";
  import CompareBar from "./CompareBar.svelte";
  import CompareStack from "./CompareStack.svelte";
  import SideTag from "./SideTag.svelte";
  import { isChanged, type ScreenshotPair, type ScreenshotsEvidence } from "./pair";

  let { pair, threshold, marked = $bindable(false), startAt = 50, onmove }: {
    pair: ScreenshotPair;
    threshold?: ScreenshotsEvidence["threshold"];
    /** Mark changes: boxes around the changed areas on both images. */
    marked?: boolean;
    /** The saved divider position, as a percent of the image width. */
    startAt?: number;
    onmove?: (position: number) => void;
  } = $props();
  let position = $state(untrack(() => startAt));
  const boxes = $derived(marked && isChanged(pair.diff, threshold));
</script>

<div class="compare" data-compare="slider">
  <CompareBar diff={pair.diff} {threshold} {marked} onmark={(next) => (marked = next)} />
  <CompareStack {pair} {boxes} clip={position}>
    <div class="control">
      <span class="line" style:left="{position}%" data-divider><span class="handle"><Icon name="arrowLeft" size={11} /><Icon name="arrowRight" size={11} /></span></span>
      <input
        type="range" min="0" max="100" step="0.5" bind:value={position}
        oninput={(event) => onmove?.(event.currentTarget.valueAsNumber)}
        aria-label="Divider between before and after" aria-valuetext="{Math.round(position)}% before"
      />
    </div>
    <div class="ends" aria-hidden="true"><SideTag side="Before" /><SideTag side="After" /></div>
  </CompareStack>
</div>

<style>
  .compare { display: grid; gap: 8px; min-width: 0; }
  /* Room for the labels and the handle over a short image, which would cut them off. */
  .compare > :global(.stack) { align-content: start; min-height: 34px; }
  /* Keep the labels outside the clipped control so they can extend past a narrow image. */
  .ends {
    position: absolute; top: 8px; left: 50%; transform: translateX(-50%);
    width: max-content; min-width: calc(100% - 16px); display: flex; gap: 8px;
    justify-content: space-between; pointer-events: none;
  }
  .control { --thumb: 24px; position: absolute; inset: 0; overflow: hidden; }
  .control:has(:focus-visible) { outline: 2px solid var(--dp-accent); outline-offset: 2px; }
  .line { position: absolute; inset-block: 0; width: 2px; margin-left: -1px; background: var(--dp-accent); }
  .handle { position: absolute; top: 50%; left: 50%; display: inline-flex; align-items: center; justify-content: center; gap: 1px; width: 30px; height: 22px; border-radius: 11px; transform: translate(-50%, -50%); background: var(--dp-accent); color: var(--dp-accent-fg); box-shadow: var(--dp-shadow-sm); }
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
