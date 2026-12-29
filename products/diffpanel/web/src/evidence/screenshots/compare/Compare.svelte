<script lang="ts">
  import type { Snippet } from "svelte";
  import Segments from "../../../shell/Segments.svelte";
  import Changes from "./Changes.svelte";
  import OnionSkin from "./OnionSkin.svelte";
  import { COMPARE_MODES, defaultMode, type CompareMode, type CompareSide, type ScreenshotPair, type ScreenshotsEvidence } from "./pair";
  import SideBySide from "./SideBySide.svelte";
  import Slider from "./Slider.svelte";
  import Toggle from "./Toggle.svelte";

  let { pair, threshold, mode = $bindable(), marked = $bindable(false), divider, ondividermove, onopen, canopen, children }: {
    pair: ScreenshotPair;
    threshold?: ScreenshotsEvidence["threshold"];
    /** The mode the viewer picked or the block asks for. Without one, the width of the place decides. */
    mode?: CompareMode;
    /** Mark changes, kept while the mode changes. */
    marked?: boolean;
    /** Where Slider's divider stands, in percent of the width. */
    divider?: number;
    /** Saves the divider position when the viewer preserves it across comparisons. */
    ondividermove?: (position: number) => void;
    /** Opens one side at full size. Slider and Onion skin, where a drag compares, leave it to a button in `children`. */
    onopen?: (side: CompareSide) => void;
    /** The sides whose image has loaded, so it can open. All of them when left out. */
    canopen?: (side: CompareSide) => boolean;
    /** Drawn beside the summary, for the side that the mode shows. */
    children?: Snippet<[CompareSide]>;
  } = $props();

  let place: HTMLElement | undefined = $state();
  let width: number | undefined = $state();
  let toggled = $state<CompareSide>("before");
  $effect(() => {
    const element = place;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => (width = element.clientWidth));
    observer.observe(element);
    return () => observer.disconnect();
  });
  const shown = $derived(mode ?? defaultMode(width));
</script>

<div class="modes" bind:this={place}>
  <Segments label="Compare mode" options={COMPARE_MODES} value={shown} onpick={(next) => (mode = next)} />
  {#if shown === "side"}
    <SideBySide {pair} {threshold} bind:marked {onopen} {canopen} />
  {:else if shown === "slider"}
    <Slider {pair} {threshold} bind:marked startAt={divider} onmove={ondividermove} />
  {:else if shown === "toggle"}
    <Toggle {pair} {threshold} bind:marked side={toggled} onpick={(next) => (toggled = next)} {onopen} {canopen} />
  {:else if shown === "onion"}
    <OnionSkin {pair} {threshold} bind:marked />
  {:else}
    <Changes {pair} {threshold} onopen={onopen && (() => onopen("after"))} canopen={canopen?.("after")} />
  {/if}
  {@render children?.(shown === "toggle" ? toggled : "after")}
</div>

<style>
  /* One flow of rows: the modes with Mark changes, the images, then the summary with what the viewer adds to it. */
  .modes { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
  .modes :global(:is(.compare, .compare > .bar)) { display: contents; }
  .modes > :global(.compare > :not(.bar)) { order: 1; flex: 0 0 100%; }
  .modes :global(.bar > .mark) { margin-left: auto; }
  .modes :global(.bar > .chip), .modes > :global(.compare ~ *) { order: 2; }
</style>
