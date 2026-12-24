<script lang="ts">
  import { areaBoxes, type PairDiff } from "./pair";

  let { src, alt, diff, mask, boxes = false }: {
    src: string;
    alt: string;
    diff: PairDiff;
    /** Draws the changed pixels over the image, which steps back behind them. */
    mask?: string;
    /** Draws a box around each changed area. */
    boxes?: boolean;
  } = $props();

  // The boxes and the mask are placed on the canvas of the pair, so an image smaller than it keeps its own share.
  let naturalWidth = $state(0);
  const share = $derived(naturalWidth ? Math.min(100, (naturalWidth * 100) / diff.width) : 100);
</script>

<div class="frame" style:aspect-ratio="{diff.width} / {diff.height}">
  <img class="shot" class:back={mask !== undefined} {src} {alt} style:width="{share}%" bind:naturalWidth />
  {#if mask !== undefined}<img class="mask" src={mask} alt="" data-mask />{/if}
  {#if boxes}
    <svg viewBox="0 0 {diff.width} {diff.height}" preserveAspectRatio="none" aria-hidden="true" data-boxes>
      <path d={areaBoxes(diff)} vector-effect="non-scaling-stroke" />
    </svg>
  {/if}
</div>

<style>
  .frame { position: relative; min-width: 0; background: var(--dp-sunken); box-shadow: 0 0 0 1px var(--dp-border); }
  .shot { display: block; height: auto; }
  .back { opacity: .35; filter: grayscale(1); }
  .mask, svg { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }
  /* A box on the edge of the canvas keeps its whole line. */
  svg { overflow: visible; }
  path { fill: none; stroke: var(--dp-danger); stroke-width: 2px; }
</style>
