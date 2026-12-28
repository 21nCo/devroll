<script lang="ts">
  import CompareBar from "./CompareBar.svelte";
  import CompareFrame from "./CompareFrame.svelte";
  import { isChanged, type ScreenshotPair, type ScreenshotsEvidence } from "./pair";

  let { pair, threshold, onopen }: {
    pair: ScreenshotPair;
    threshold?: ScreenshotsEvidence["threshold"];
    /** Opens the after image at full size. */
    onopen?: () => void;
  } = $props();
  const changed = $derived(isChanged(pair.diff, threshold));
</script>

<div class="compare" data-compare="diff">
  <CompareBar diff={pair.diff} {threshold} />
  <CompareFrame
    image={pair.after}
    alt={changed ? `${pair.label}, after, with the changes highlighted` : `${pair.label}, after`}
    diff={pair.diff}
    mask={changed ? pair.mask : undefined}
    boxes={changed}
    {onopen}
  />
</div>

<style>
  .compare { display: grid; gap: 8px; min-width: 0; }
</style>
