<script lang="ts">
  import CompareBar from "./CompareBar.svelte";
  import CompareFrame from "./CompareFrame.svelte";
  import Sides from "./Sides.svelte";
  import SideTag from "./SideTag.svelte";
  import { isChanged, type CompareSide, type ScreenshotPair, type ScreenshotsEvidence } from "./pair";

  let { pair, threshold, marked = $bindable(false), onopen, canopen }: {
    pair: ScreenshotPair;
    threshold?: ScreenshotsEvidence["threshold"];
    /** Mark changes: boxes around the changed areas on both images. */
    marked?: boolean;
    /** Opens one side at full size. */
    onopen?: (side: CompareSide) => void;
    /** The sides whose image has loaded, so it can open. All of them when left out. */
    canopen?: (side: CompareSide) => boolean;
  } = $props();
  const boxes = $derived(marked && isChanged(pair.diff, threshold));
</script>

<div class="compare" data-compare="side">
  <CompareBar diff={pair.diff} {threshold} {marked} onmark={(next) => (marked = next)} />
  <Sides>
    <figure>
      <figcaption><SideTag side="Before" /></figcaption>
      <CompareFrame image={pair.before} alt="{pair.label}, before" diff={pair.diff} {boxes} onopen={onopen && (() => onopen("before"))} canopen={canopen?.("before")} />
    </figure>
    <figure>
      <figcaption><SideTag side="After" /></figcaption>
      <CompareFrame image={pair.after} alt="{pair.label}, after" diff={pair.diff} {boxes} onopen={onopen && (() => onopen("after"))} canopen={canopen?.("after")} />
    </figure>
  </Sides>
</div>

<style>
  .compare { display: grid; gap: 8px; min-width: 0; }
  figure { display: grid; align-content: start; gap: 4px; min-width: 0; margin: 0; }
</style>
