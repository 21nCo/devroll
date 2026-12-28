<script lang="ts">
  import CompareBar from "./CompareBar.svelte";
  import CompareStack from "./CompareStack.svelte";
  import SideTag from "./SideTag.svelte";
  import { isChanged, type ScreenshotPair, type ScreenshotsEvidence } from "./pair";

  let { pair, threshold, marked = $bindable(false) }: {
    pair: ScreenshotPair;
    threshold?: ScreenshotsEvidence["threshold"];
    /** Mark changes: boxes around the changed areas on both images. */
    marked?: boolean;
  } = $props();
  const boxes = $derived(marked && isChanged(pair.diff, threshold));
  /** Percent of the after image that shows over the before image. */
  let strength = $state(50);
</script>

<div class="compare" data-compare="onion">
  <CompareBar diff={pair.diff} {threshold} {marked} onmark={(next) => (marked = next)} />
  <div class="fade">
    <span aria-hidden="true"><SideTag side="Before" /></span>
    <input type="range" min="0" max="100" bind:value={strength} aria-label="Opacity of the after image" aria-valuetext="{strength}%" />
    <span aria-hidden="true"><SideTag side="After" /></span>
  </div>
  <CompareStack {pair} {boxes} opacity={strength / 100} />
</div>

<style>
  .compare { display: grid; gap: 8px; min-width: 0; }
  .fade { display: flex; align-items: center; gap: 8px; }
  input { flex: 0 1 240px; min-width: 0; margin: 0; accent-color: var(--dp-accent); }
</style>
