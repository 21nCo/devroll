<script lang="ts">
  import Segments from "../../../shell/Segments.svelte";
  import Changes from "./Changes.svelte";
  import OnionSkin from "./OnionSkin.svelte";
  import { COMPARE_MODES, defaultMode, type CompareMode, type ScreenshotPair, type ScreenshotsEvidence } from "./pair";
  import SideBySide from "./SideBySide.svelte";
  import Slider from "./Slider.svelte";
  import Toggle from "./Toggle.svelte";

  let { pair, threshold, mode = $bindable(), marked = $bindable(false), divider = $bindable(50) }: {
    pair: ScreenshotPair;
    threshold?: ScreenshotsEvidence["threshold"];
    /** The mode the viewer picked or the block asks for. Without one, the width of the place decides. */
    mode?: CompareMode;
    /** Mark changes, kept while the mode changes. */
    marked?: boolean;
    /** Where Slider's divider stands, in percent of the width. */
    divider?: number;
  } = $props();

  let place: HTMLElement | undefined = $state();
  let width: number | undefined = $state();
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
    <SideBySide {pair} {threshold} bind:marked />
  {:else if shown === "slider"}
    <Slider {pair} {threshold} bind:marked bind:position={divider} />
  {:else if shown === "toggle"}
    <Toggle {pair} {threshold} bind:marked />
  {:else if shown === "onion"}
    <OnionSkin {pair} {threshold} bind:marked />
  {:else}
    <Changes {pair} {threshold} />
  {/if}
</div>

<style>
  .modes { display: grid; gap: 8px; min-width: 0; }
</style>
