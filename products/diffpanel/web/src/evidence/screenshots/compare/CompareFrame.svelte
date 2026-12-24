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

  // The boxes and the mask are placed on the canvas of the pair, so an image smaller than it keeps its own share. The
  // canvas counts pixels as the file stores them, so the image is drawn without the turn an EXIF orientation asks for.
  // Browsers can still report the size with that turn; the drawn box shows whether its sides are swapped. They can also
  // scale the natural size by an EXIF resolution, so the size comes from the decoded pixels where the browser gives them.
  let image: HTMLImageElement;
  let pixels: { width: number; height: number } | undefined;
  let storedWidth = $state(0);
  const share = $derived(storedWidth ? Math.min(100, (storedWidth * 100) / diff.width) : 100);

  function measure() {
    const size = pixels ?? { width: image.naturalWidth, height: image.naturalHeight };
    // The unrounded box, because a nearly square image can round to equal sides. Equal sides never count as swapped.
    const { width, height } = image.getBoundingClientRect();
    const swapped = (size.width - size.height) * (width - height) < 0;
    storedWidth = swapped ? size.height : size.width;
  }

  function load() {
    pixels = decodedSize();
    measure();
  }

  /** A video frame gives the size as stored in Chromium and WebKit. An image bitmap does not: WebKit scales it too. */
  function decodedSize() {
    try {
      const frame = new VideoFrame(image, { timestamp: 0 });
      const { width, height } = frame.visibleRect!;
      frame.close();
      return { width, height };
    } catch {
      // Without video frames, or for an image of another origin, the natural size has to do.
      return undefined;
    }
  }

  // An image that loads while it is hidden has no drawn box yet, so it is measured again once it does.
  $effect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(image);
    return () => observer.disconnect();
  });
</script>

<div class="frame" style:aspect-ratio="{diff.width} / {diff.height}">
  <img
    class="shot" class:back={mask !== undefined} {src} {alt} style:width="{share}%"
    bind:this={image} onload={load}
  />
  {#if mask !== undefined}<img class="mask" src={mask} alt="" data-mask />{/if}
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
