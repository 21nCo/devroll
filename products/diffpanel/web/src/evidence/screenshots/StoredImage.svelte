<script lang="ts">
  import type { StoredImage } from "./library";

  // Draws an image that does not turn itself: `stored.orientation` is the turn its EXIF data asked for. In an exported
  // page, one element carries the image under an `id`, and another place shows it again with `from`.
  let { stored, label, href, id, ref, from, cover = false, hidden = false, onload, onerror }: {
    stored: StoredImage;
    /** The text alternative. Without one, the image is decoration. */
    label?: string;
    href?: string;
    id?: string;
    ref?: string;
    from?: string;
    /** Fills the place from the top left, as a thumbnail does, and else fits inside it. */
    cover?: boolean;
    hidden?: boolean;
    onload?: () => void;
    onerror?: (event: Event) => void;
  } = $props();
  const { width, height, orientation = 1 } = $derived(stored);
  const sideways = $derived(orientation >= 5);
  /** By EXIF orientation: where a stored pixel is drawn. */
  const turn = $derived([
    [1, 0, 0, 1, 0, 0], [-1, 0, 0, 1, width, 0], [-1, 0, 0, -1, width, height], [1, 0, 0, -1, 0, height],
    [0, 1, 1, 0, 0, 0], [0, 1, -1, 0, height, 0], [0, -1, -1, 0, height, width], [0, -1, 1, 0, 0, width],
  ][orientation - 1]!);
</script>

<svg class:cover viewBox="0 0 {sideways ? height : width} {sideways ? width : height}" style:visibility={hidden ? "hidden" : undefined}
  preserveAspectRatio={cover ? "xMinYMin slice" : "xMidYMid meet"} role={label ? "img" : undefined} aria-label={label} aria-hidden={label ? undefined : "true"}>
  <g transform="matrix({turn.join(' ')})">
    {#if from}<use href="#{from}" />{:else}<image {id} data-image={ref} {href} {width} {height} {onload} {onerror} />{/if}
  </g>
</svg>

<style>
  svg { display: block; width: 100%; max-height: 420px; }
  .cover { height: 100%; max-height: none; }
</style>
