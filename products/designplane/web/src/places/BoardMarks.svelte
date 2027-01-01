<script lang="ts">
  import type { PluginMark } from "@designplane/core";
  import { isSmallAsset, noteWidth } from "../canvas/layout";

  /** What the places cover, cut off and leave alone, over an asset at its own size, and under it what each mark means. */
  let { marks, width, height }: { marks: readonly PluginMark[]; width: number; height: number } = $props();
  // The note is no wider than its asset, so it never reaches the next one. Beside a small asset the board keeps this much room.
  const widest = $derived(isSmallAsset(width) ? `${Math.max(...marks.map(noteWidth))}px` : `calc(${width}px * var(--zoom))`);
  const meanings = $derived([...new Map(marks.map((mark) => [mark.label, mark])).values()]);
  const round = ({ width, height, radius = 0 }: PluginMark) => width === height && radius * 2 >= height;
  const id = $props.id();
</script>

<div class="marks" style:height="{height}px">
  <svg viewBox="0 0 {width} {height}" {width} {height} aria-hidden="true">
    <defs><pattern id="{id}-hatch" width="16" height="16" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="16" height="16" class="wash" /><line x1="0" y1="0" x2="0" y2="16" class="line" /></pattern></defs>
    {#each marks as mark, index (index)}
      <rect x={mark.x} y={mark.y} width={mark.width} height={mark.height} rx={mark.radius ?? 0} class={mark.kind} fill={mark.kind === "keep" ? "none" : `url(#${id}-hatch)`} />
    {/each}
  </svg>
  <ul style:max-width={widest} aria-label="What the marks mean">
    {#each meanings as mark (mark.label)}
      <li><span class="swatch" class:round={round(mark)} data-kind={mark.kind}></span><span>{mark.label}</span></li>
    {/each}
  </ul>
</div>

<style>
  .marks {
    position: absolute;
    inset-inline: 0;
    inset-block-end: 0;
    z-index: var(--z-tile-shield);
    pointer-events: none;
  }

  svg { position: absolute; inset: 0; overflow: visible; }

  /* The marks lie on pictures of any colour, so they carry their own contrast. */
  .wash { fill: var(--uifn-color-danger-solid); fill-opacity: 0.34; }
  .line { stroke: var(--uifn-color-danger-solid); stroke-width: 5; }
  .cover, .cut { stroke: var(--uifn-color-danger-solid); stroke-width: calc(1.5px * var(--inv-zoom)); }
  .keep { stroke: var(--uifn-color-success-solid); stroke-width: calc(2px * var(--inv-zoom)); stroke-dasharray: calc(6px * var(--inv-zoom)) calc(4px * var(--inv-zoom)); }

  ul {
    position: absolute;
    top: calc(100% + var(--uifn-space-2) * var(--inv-zoom));
    left: 0;
    display: grid;
    box-sizing: border-box;
    width: max-content;
    margin: 0;
    padding: var(--uifn-space-1) var(--uifn-space-2);
    border: 1px solid var(--uifn-color-border-default);
    border-radius: var(--uifn-radius-md);
    background: var(--uifn-color-surface-raised);
    color: var(--uifn-color-text-primary);
    font-size: var(--uifn-typography-size-xs);
    line-height: 18px;
    list-style: none;
    overflow-wrap: anywhere;
    transform: scale(var(--inv-zoom));
    transform-origin: 0 0;
  }

  li { display: flex; align-items: center; gap: var(--uifn-space-2); }

  .swatch {
    flex: none;
    box-sizing: border-box;
    width: var(--uifn-space-3);
    height: var(--uifn-space-2);
    border: 1.5px solid var(--uifn-color-danger-solid);
    background: color-mix(in srgb, var(--uifn-color-danger-solid) 40%, transparent);
  }

  .swatch.round { height: var(--uifn-space-3); border-radius: var(--uifn-radius-full); }
  .swatch[data-kind="keep"] { border: 1.5px dashed var(--uifn-color-success-solid); background: none; }
</style>
