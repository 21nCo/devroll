<script lang="ts">
  import CompareBar from "./CompareBar.svelte";
  import CompareFrame from "./CompareFrame.svelte";
  import { isChanged, type ScreenshotPair, type ScreenshotsEvidence } from "./pair";

  let { pair, threshold, marked = $bindable(false) }: {
    pair: ScreenshotPair;
    threshold?: ScreenshotsEvidence["threshold"];
    /** Mark changes: boxes around the changed areas on both images. */
    marked?: boolean;
  } = $props();
  const boxes = $derived(marked && isChanged(pair.diff, threshold));
</script>

<div class="compare" data-compare="side">
  <CompareBar diff={pair.diff} {threshold} {marked} onmark={(next) => (marked = next)} />
  <div class="sides">
    <figure>
      <figcaption class="xs muted">Before</figcaption>
      <CompareFrame image={pair.before} alt="{pair.label}, before" diff={pair.diff} {boxes} />
    </figure>
    <figure>
      <figcaption class="xs muted">After</figcaption>
      <CompareFrame image={pair.after} alt="{pair.label}, after" diff={pair.diff} {boxes} />
    </figure>
  </div>
</div>

<style>
  .compare { display: grid; gap: 8px; min-width: 0; }
  .sides { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
  figure { display: grid; align-content: start; gap: 4px; min-width: 0; margin: 0; }
</style>
