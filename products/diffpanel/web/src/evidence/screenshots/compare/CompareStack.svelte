<script lang="ts">
  import type { Snippet } from "svelte";
  import CompareFrame from "./CompareFrame.svelte";
  import type { ScreenshotPair } from "./pair";

  let { pair, boxes, only, clip, opacity, onopen, canopen, children }: {
    pair: ScreenshotPair;
    boxes: boolean;
    /** Shows one side only. The other stays loaded, so switching never waits for an image. */
    only?: "before" | "after";
    /** Percent of the width, from the left, that is cut off the after image. */
    clip?: number;
    /** Opacity of the after image, from 0 to 1. */
    opacity?: number;
    /** Opens the image that `only` shows at full size, on a click. */
    onopen?: () => void;
    /** That image has loaded, so it can open. */
    canopen?: boolean;
    /** Drawn over both images. */
    children?: Snippet;
  } = $props();
</script>

<!-- The after image lies over the before image. Both are drawn on the canvas of the pair, so their pixels line up. -->
<div class="stack">
  <div data-side="before" style:visibility={only === "after" ? "hidden" : undefined}>
    <CompareFrame image={pair.before} alt="{pair.label}, before" diff={pair.diff} {boxes} onopen={only === "before" ? onopen : undefined} {canopen} />
  </div>
  <!-- The other three edges leave room for the frame's border and for a box on the edge of the canvas. -->
  <div
    data-side="after"
    style:visibility={only === "before" ? "hidden" : undefined}
    style:clip-path={clip === undefined ? undefined : `inset(-2px -2px -2px ${clip}%)`}
    style:opacity
  >
    <CompareFrame image={pair.after} alt="{pair.label}, after" diff={pair.diff} {boxes} onopen={only === "after" ? onopen : undefined} {canopen} />
  </div>
  {@render children?.()}
</div>

<style>
  .stack { position: relative; display: grid; min-width: 0; }
  .stack > div { grid-area: 1 / 1; min-width: 0; }
</style>
