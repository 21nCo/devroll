<script lang="ts">
  import { placeUrlPath } from "@designplane/core";
  import { Button } from "@uifn/components-svelte/button";
  import { TILE_SANDBOX, tileAddress } from "../lib/capture";
  import Icon from "../ui/Icon.svelte";
  import { PLACE_ICONS } from "../ui/icons";
  import type { PlaceTheme } from "./tiles";
  import { smallPicture, type ViewerPlace } from "./viewer";
  import { versionsToAsk, type VersionChoice } from "./versions";

  /** A place in the viewer's list: its close-up as a small live picture that takes no input. */
  let { entry, asset, theme, versions, origin, open, onclick }: {
    entry: ViewerPlace; asset: string; theme: PlaceTheme; versions: VersionChoice; origin: string | null; open: boolean; onclick: () => void;
  } = $props();
  const WIDTH = 188;
  const HIGHEST = 150;
  const place = $derived(entry.place);
  const picture = $derived(smallPicture(place, WIDTH, HIGHEST));
  const urlPath = $derived(placeUrlPath({ plugin: entry.plugin.name, place: place.id, brand: entry.brand.id, asset, theme, size: "close", versions: versionsToAsk(entry.brand, place.shows, versions) }));
  // Loaded again only when the page or what it shows changed.
  const loaded = $derived(`${entry.revision} ${urlPath}`);
  const src = $derived(origin !== null && loaded ? tileAddress({ urlPath, variants: {} }, origin)?.src : undefined);

  let row = $state<HTMLElement>();
  $effect(() => { if (open) row?.scrollIntoView?.({ block: "nearest" }); });
</script>

<div bind:this={row} class="row">
  <Button.Root variant="ghost" class="dp-place" aria-current={open || undefined} {onclick}>
    <span class="picture" style:height="{picture.height}px">
      <!-- A new frame each time: a new address differs only after the #, and a frame that is there loads nothing for that. -->
      {#key src}
        <iframe {src} title="" tabindex="-1" aria-hidden="true" loading="lazy" sandbox={TILE_SANDBOX} referrerpolicy="no-referrer"
          style:width="{place.close.width}px" style:height="{place.close.height}px" style:border-radius={picture.radius}
          style:transform="scale({picture.scale}) translateY({-picture.up}px)"></iframe>
      {/key}
    </span>
    <span class="flex items-center gap-2">{#if place.icon}<Icon name={PLACE_ICONS[place.icon]} size={14} />{/if}<span class="whitespace-normal text-start">{place.title}</span></span>
  </Button.Root>
</div>

<style>
  .row { flex: none; }

  .row :global(.dp-place) {
    display: grid;
    width: 100%;
    height: auto;
    justify-content: start;
    justify-items: start;
    gap: var(--uifn-space-2);
    padding: var(--uifn-space-2) calc(var(--uifn-space-2) + 1px);
    font-weight: normal;
  }

  .row :global(.dp-place[aria-current="true"]) {
    background: var(--uifn-color-accent-subtle);
    color: var(--uifn-color-accent-text);
  }

  .picture {
    position: relative;
    display: block;
    width: 188px;
    overflow: hidden;
    border-radius: var(--uifn-radius-md);
    background: var(--uifn-color-surface-sunken);
    box-shadow: 0 0 0 1px var(--uifn-color-border-default);
  }

  iframe {
    position: absolute;
    border: 0;
    inset: 0 auto auto 0;
    pointer-events: none;
    transform-origin: 0 0;
  }
</style>
