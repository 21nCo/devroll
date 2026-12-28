<script lang="ts">
  import OpenPicture from "./OpenPicture.svelte";
  import { areaBoxes, type PairDiff, type PairImage } from "./pair";

  let { image, alt, diff, mask, boxes = false, onopen, canopen = true }: {
    image: PairImage;
    alt: string;
    diff: PairDiff;
    /** Draws the changed pixels over the image, which steps back behind them. */
    mask?: string;
    /** Draws a box around each changed area. */
    boxes?: boolean;
    /** Opens the image at full size on a click. Left out where images lie over each other. */
    onopen?: () => void;
    /** The image has loaded, so it can open. */
    canopen?: boolean;
  } = $props();

  // The boxes and the mask are placed on the canvas of the pair, so an image smaller than it keeps its own share. The
  // canvas counts pixels as the file stores them, so the image is drawn from its recorded size and without the turn an
  // EXIF orientation asks for. The size a browser reports can be turned or scaled by the file's EXIF tags.
  const share = $derived((image.width * 100) / diff.width);
</script>

<div class="frame" style:aspect-ratio="{diff.width} / {diff.height}">
  <img
    class="shot" class:back={mask !== undefined} src={image.src} {alt}
    style:width="{share}%" style:aspect-ratio="{image.width} / {image.height}"
  />
  {#if mask !== undefined}<img class="mask" src={mask} alt="" data-mask />{/if}
  {#if onopen}<OpenPicture {alt} {onopen} disabled={!canopen} />{/if}
  {#if boxes}
    <svg viewBox="0 0 {diff.width} {diff.height}" preserveAspectRatio="none" aria-hidden="true" data-boxes>
      <path d={areaBoxes(diff)} vector-effect="non-scaling-stroke" />
    </svg>
  {/if}
</div>

<style>
  .frame { position: relative; min-width: 0; background: var(--dp-sunken); box-shadow: 0 0 0 1px var(--dp-border); }
  .shot { display: block; height: auto; image-orientation: none; }
  .back { opacity: .35; filter: grayscale(1); }
  .mask, svg { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }
  /* A box on the edge of the canvas keeps its whole line. */
  svg { overflow: visible; }
  path { fill: none; stroke: var(--dp-danger); stroke-width: 2px; }
</style>
