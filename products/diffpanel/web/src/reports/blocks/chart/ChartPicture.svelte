<script lang="ts">
  import type { Snippet } from "svelte";
  import type { ChartPictures } from "./pictures";
  import SidewaysHint from "./SidewaysHint.svelte";

  // The finished pictures of one chart in an export. The frame's width picks the size, so no script is needed, and the
  // colours are those of the page.
  let { chart, details, values }: { chart: ChartPictures; details: Snippet; values: Snippet } = $props();
  const { pictures, fallback } = $derived(chart);
</script>

<svelte:head>
  {#if fallback}
    <!-- eslint-disable-next-line svelte/no-at-html-tags (CSS contains only generated widths and a generated class) -->
    {@html `<style>${fallback.style}</style>`}
  {/if}
</svelte:head>
<div class="pictures {fallback?.selector ?? ''}" class:three={pictures.length > 2}>
  <div class="fitted">
    {#each pictures as picture (picture.size)}
      <div class="picture {picture.size}">
        <SidewaysHint width={picture.width} />
        <!-- eslint-disable-next-line svelte/no-at-html-tags (drawn by this export; every label in it is escaped) -->
        {@html picture.svg}
      </div>
    {/each}
    {@render details()}
  </div>
  {#if fallback}<div class="overflow" hidden>{@render values()}</div>{/if}
</div>

<style>
  .pictures { container-type: inline-size; }
  .picture > :global(svg) { display: block; margin-inline: auto; }
  .picture :global(a:is(:hover, :focus-visible) :is(rect, path)) { stroke: var(--dp-accent); }
  .middle, .wide { display: none; }
  @container (min-width: 440px) {
    .three .narrow { display: none; }
    .three .middle { display: block; }
  }
  @container (min-width: 640px) {
    .narrow, .three .middle { display: none; }
    .wide { display: block; }
  }
</style>
