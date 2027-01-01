<script module lang="ts">
  const FONT = "600 11px system-ui, sans-serif";
  let pen: CanvasRenderingContext2D | null | undefined;
  function textWidth(text: string): number {
    if (pen === undefined) {
      pen = document.createElement("canvas").getContext("2d");
      if (pen) pen.font = FONT;
    }
    return pen?.measureText(text).width ?? text.length * 6;
  }
</script>

<script lang="ts">
  import type { PagePart } from "@designplane/core";
  import { behind, OUTSIDE, outsideRadius, placeTags, TAG_HEIGHT } from "./marks";

  /** Over the page of a place: where each asset lies, what lies over it, and the size it is shown at. All of it was measured on the page. */
  let { parts, width, height, fileSize }: {
    parts: readonly PagePart[]; width: number; height: number; fileSize: (type: string) => { width: number; height: number } | undefined;
  } = $props();
  const tags = $derived(placeTags(parts, { width, height }, fileSize, textWidth));
  const radius = ({ corners }: PagePart) => corners.map((corner) => `${outsideRadius(corner)}px`).join(" ");
</script>

<div class="marks">
  {#each parts as part, index (index)}
    <span class="part" class:covers={part.covers} class:hatched={part.covers && !part.asset} data-asset={part.asset?.type}
      style:left="{part.x - OUTSIDE}px" style:top="{part.y - OUTSIDE}px" style:width="{part.width + OUTSIDE * 2}px" style:height="{part.height + OUTSIDE * 2}px" style:border-radius={radius(part)} style:clip-path={behind(part, parts)}></span>
  {/each}
  {#each tags as tag, index (index)}
    <span class="tag" style:left="{tag.x}px" style:top="{tag.y}px" style:width="{tag.width}px" style:height="{TAG_HEIGHT}px" style:font={FONT}>{tag.text}</span>
  {/each}
</div>

<style>
  /* The marks lie on pages of any colour, light and dark, so their own colours stay the same. */
  .marks {
    --keep: #12a150;
    --over: #e0245e;
    position: absolute;
    inset: 0;
    z-index: var(--z-tile-shield);
    pointer-events: none;
  }

  .part,
  .tag {
    position: absolute;
    box-sizing: border-box;
  }

  .part { border: 2px dashed var(--keep); }
  .part.covers { border: 2px solid var(--over); }

  .part.hatched {
    background: repeating-linear-gradient(45deg, color-mix(in srgb, var(--over) 50%, transparent) 0 3px, transparent 3px 9px) padding-box;
  }

  .tag {
    display: grid;
    place-items: center;
    background: #0b7a3b;
    color: #fff;
    white-space: nowrap;
  }
</style>
