<script lang="ts">
  import { Button } from "@uifn/components-svelte/button";
  import { Menu, type ComposedItem } from "@uifn/components-svelte/composed";
  import { untrack } from "svelte";
  import CommentBox from "../canvas/CommentBox.svelte";
  import Tile from "../canvas/Tile.svelte";
  import ToolDock from "../canvas/ToolDock.svelte";
  import type { Size } from "../canvas/view";
  import type { Workspace } from "../state/workspace.svelte";
  import Icon from "../ui/Icon.svelte";
  import IconButton from "../ui/IconButton.svelte";
  import { PLACE_ICONS } from "../ui/icons";
  import Kbd from "../ui/Kbd.svelte";
  import ExportMenu from "./ExportMenu.svelte";
  import MarksButton from "./MarksButton.svelte";
  import SmallPlace from "./SmallPlace.svelte";
  import ThemeSwitch from "./ThemeSwitch.svelte";
  import VersionMenu from "./VersionMenu.svelte";
  import { themesOf } from "./plan";
  import { isAt, placeViewer, viewerAssets, viewerPlaces, viewerTiles, type ViewerAt } from "./viewer";

  let { ws, at, surface = $bindable() }: { ws: Workspace; at: ViewerAt; surface?: HTMLElement } = $props();

  let room = $state.raw<Size>({ width: 0, height: 0 });
  const origin = $derived(ws.project.info?.devServerOrigin ?? null);
  const info = $derived(ws.project.places);
  const brandId = $derived(at.brand);
  const asset = $derived(at.asset);
  const brandName = $derived(info.brands.find(({ brand }) => brand.id === brandId)?.brand.name ?? "");
  const assets = $derived(viewerAssets(info, brandId, at.plugin));
  const assetName = $derived(assets.find(({ id }) => id === asset)?.title ?? "");
  const items = $derived(assets.map(({ id, title }): ComposedItem => ({ value: id, label: title })));
  const places = $derived(viewerPlaces(info, brandId, asset));
  const shown = $derived(places.find((each) => isAt(each, at)) ?? null);
  const layout = $derived(shown && room.width > 0 ? placeViewer(viewerTiles(shown, asset, ws.placeTheme, room.width, ws.versionChoice), room) : null);
  const finding = $derived(layout?.tiles.find(({ spec }) => spec.place?.finding)?.spec.place?.finding);
  let scroll = $state.raw({ x: 0, y: 0 });

  // Pins and the comment's box stand on these pages while the viewer is open.
  $effect(() => { ws.viewerStage = { tiles: layout?.tiles ?? [], size: room, scroll }; });
  $effect(() => () => { ws.viewerStage = null; });
  const placeKey = $derived(`${at.plugin}/${at.place}`);

  $effect(() => {
    const node = surface;
    if (!node) return;
    const measure = () => { room = { width: node.clientWidth, height: node.clientHeight }; };
    untrack(measure);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  });

  // Another place starts at its top.
  $effect(() => {
    void [placeKey, brandId, asset];
    if (surface) Object.assign(surface, { scrollTop: 0, scrollLeft: 0 });
  });
</script>

<nav class="rail" aria-label="Places of the {assetName}">
  <div class="grid justify-items-start p-2">
    <Menu {items} size="sm" variant="ghost" aria-label="Asset: {brandName} {assetName}" onSelect={(id: string) => ws.openViewer(brandId, id, at.plugin)}>
      {#snippet trigger()}<Icon name="image" /><span class="truncate">{brandName} {assetName}</span><Icon name="caret" size={12} />{/snippet}
      {#snippet item(entry: ComposedItem)}
        <span class="flex-1 pe-6">{entry.label}</span>
        <span class="inline-flex w-4 justify-center">{#if entry.value === asset}<Icon name="check" size={14} />{/if}</span>
      {/snippet}
    </Menu>
    <VersionMenu {ws} brand={brandId} type={asset} plugin={at.plugin} label="Version" />
  </div>
  <div class="list">
    {#each places as entry (`${entry.plugin.name}/${entry.place.id}`)}
      <SmallPlace {entry} {asset} theme={themesOf(ws.placeTheme)[0] ?? "light"} versions={ws.versionChoice} {origin} open={isAt(entry, at)}
        onclick={() => ws.showInViewer({ ...at, plugin: entry.plugin.name, place: entry.place.id })} />
    {/each}
  </div>
</nav>

<div class="stage">
  {#if shown}
    <div class="bar" role="group" aria-label="Asset in a place">
      <Button.Root size="sm" variant="ghost" onclick={() => ws.closeViewer()}>
        <Button.Icon><Icon name="collapse" /></Button.Icon><Button.Label>Back to scenes</Button.Label><Kbd keys={["Esc"]} />
      </Button.Root>
      {#if places.length > 1}
        <span class="flex flex-none items-center gap-1">
          <IconButton label="The place before (←)" icon="arrowLeft" onclick={() => ws.turnViewer(-1)} />
          <IconButton label="The next place (→)" icon="arrowRight" onclick={() => ws.turnViewer(1)} />
        </span>
      {/if}
      <h2>
        {#if shown.place.icon}<Icon name={PLACE_ICONS[shown.place.icon]} />{/if}
        <span class="truncate font-semibold text-fg">{shown.place.title}</span>
        <span class="truncate text-muted">{brandName} {assetName}</span>
      </h2>
      <span class="ms-auto flex flex-wrap items-center gap-2"><ThemeSwitch theme={ws.placeTheme} change={(theme) => ws.setPlaceTheme(theme)} /><MarksButton {ws} /><ExportMenu {ws} brand={brandId} {asset} plugin={at.plugin} /></span>
      <p class="rule">
        {#if finding}<span class="finding"><Icon name="warning" size={14} />{finding}</span>{/if}
        <span class="line"><span>{shown.place.sentence}</span><span>{shown.plugin.note}</span></span>
      </p>
    </div>
  {/if}
  <div class="view">
  <main bind:this={surface} class="surface" class:commenting={ws.commentMode} tabindex="-1" aria-label="Viewer"
    onscroll={({ currentTarget }) => { scroll = { x: currentTarget.scrollLeft, y: currentTarget.scrollTop }; }}>
    {#if layout && origin !== null}
      <div class="pages" style:width="{layout.width}px" style:height="{layout.height}px">
        {#each layout.tiles as tile (tile.spec.id)}<Tile {ws} box={tile} {origin} live viewer />{/each}
      </div>
    {/if}
  </main>
  {#if ws.commentDraft}<CommentBox {ws} draft={ws.commentDraft.context} />{/if}
  </div>
  <div class="tools"><ToolDock {ws} hasPages={false} strip /></div>
</div>

<style>
  .rail {
    display: flex;
    width: calc(var(--uifn-space-12) * 4.75);
    min-height: 0;
    flex: none;
    flex-direction: column;
    border-inline-end: 1px solid var(--uifn-color-border-default);
    background: var(--uifn-color-surface-depth-1);
  }

  .list {
    display: flex;
    min-height: 0;
    flex: 1;
    flex-direction: column;
    gap: var(--uifn-space-1);
    padding: 0 var(--uifn-space-2) var(--uifn-space-4);
    overflow-y: auto;
  }

  .stage {
    display: flex;
    min-width: 0;
    flex: 1;
    flex-direction: column;
  }

  .bar {
    display: flex;
    min-height: calc(var(--uifn-space-1) * 11);
    flex: none;
    flex-wrap: wrap;
    align-items: center;
    padding: var(--uifn-space-1) var(--uifn-space-3) var(--uifn-space-1) var(--uifn-space-1);
    border-block-end: 1px solid var(--uifn-color-border-default);
    background: var(--uifn-color-surface-depth-1);
    column-gap: var(--uifn-space-3);
  }

  h2 {
    display: flex;
    min-width: 0;
    align-items: center;
    gap: var(--uifn-space-2);
    margin: 0;
    font-size: var(--uifn-typography-size-sm);
    font-weight: normal;
  }

  .rule {
    display: grid;
    flex-basis: 100%;
    gap: var(--uifn-space-1);
    margin: 0;
    padding: var(--uifn-space-1) var(--uifn-space-2) var(--uifn-space-2);
    color: var(--uifn-color-text-muted);
    font-size: var(--uifn-typography-size-xs);
  }

  .line { display: flex; flex-wrap: wrap; justify-content: space-between; column-gap: var(--uifn-space-6); }
  .finding { display: flex; align-items: center; gap: var(--uifn-space-1); color: var(--uifn-color-text-primary); font-weight: var(--uifn-typography-weight-medium); }
  .finding :global(svg) { flex: none; color: var(--uifn-color-warning-solid); }

  .view {
    position: relative;
    min-height: 0;
    flex: 1;
  }

  .surface {
    position: relative;
    height: 100%;
    overflow: auto;
    background: var(--uifn-color-surface-canvas);
    outline: none;
  }

  .surface.commenting { cursor: crosshair; }

  /* The pages stand at their real size, with the rows a window has on the canvas. */
  .pages {
    --zoom: 1;
    --inv-zoom: 1;
    position: relative;
  }

  /* Under the page: over it, the tools would cover the asset. */
  .tools {
    flex: none;
    border-block-start: 1px solid var(--uifn-color-border-default);
    background: var(--uifn-color-surface-depth-1);
  }
</style>
