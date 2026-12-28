<script lang="ts">
  import Segments from "../../../shell/Segments.svelte";
  import CompareBar from "./CompareBar.svelte";
  import CompareStack from "./CompareStack.svelte";
  import SideTag from "./SideTag.svelte";
  import { isChanged, type CompareSide, type ScreenshotPair, type ScreenshotsEvidence } from "./pair";

  let { pair, threshold, marked = $bindable(false), side = $bindable("before"), onopen, canopen }: {
    pair: ScreenshotPair;
    threshold?: ScreenshotsEvidence["threshold"];
    /** Mark changes: boxes around the changed areas on the image shown. */
    marked?: boolean;
    /** The image shown. */
    side?: CompareSide;
    /** Opens the image shown at full size. */
    onopen?: (side: CompareSide) => void;
    /** The sides whose image has loaded, so it can open. All of them when left out. */
    canopen?: (side: CompareSide) => boolean;
  } = $props();
  const boxes = $derived(marked && isChanged(pair.diff, threshold));
  const sides = [{ id: "before", label: "Before" }, { id: "after", label: "After" }] as const;
</script>

<div class="compare" data-compare="toggle">
  <CompareBar diff={pair.diff} {threshold} {marked} onmark={(next) => (marked = next)} />
  <div><Segments label="Image shown" options={sides} value={side} onpick={(next) => (side = next)} /></div>
  <CompareStack {pair} {boxes} only={side} onopen={onopen && (() => onopen(side))} canopen={canopen?.(side)}>
    <!-- The buttons above already say which image is shown. -->
    <div class="corner" aria-hidden="true"><SideTag side={side === "before" ? "Before" : "After"} /></div>
  </CompareStack>
</div>

<style>
  .compare { display: grid; gap: 8px; min-width: 0; }
  .corner { position: absolute; top: 8px; left: 8px; pointer-events: none; }
</style>
