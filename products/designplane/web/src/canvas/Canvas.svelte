<script lang="ts">
  import { Button } from "@uifn/components-svelte/button";
  import type { Workspace } from "../state/workspace.svelte";
  import CanvasEmpty from "./CanvasEmpty.svelte";
  import CanvasHud from "./CanvasHud.svelte";
  import ToolDock from "./ToolDock.svelte";
  import CommentBox from "./CommentBox.svelte";
  import FrameHeader from "./FrameHeader.svelte";
  import { canvasInput } from "./input";
  import { ROUTES_GROUP, screenPathOf } from "./layout";
  import PageSwitch from "./PageSwitch.svelte";
  import ResultOnCanvas from "./ResultOnCanvas.svelte";
  import ScreenPath from "./ScreenPath.svelte";
  import Tile from "./Tile.svelte";
  import BrandHeader from "../places/BrandHeader.svelte";
  import ExportMenu from "../places/ExportMenu.svelte";
  import MarksButton from "../places/MarksButton.svelte";
  import MissingMenu from "../places/MissingMenu.svelte";
  import { viewerStart } from "../places/viewer";
  import Icon from "../ui/Icon.svelte";

  let { ws, surface = $bindable() }: { ws: Workspace; surface?: HTMLElement } = $props();

  const LIVE_SWEEP_MS = 5000;

  const origin = $derived(ws.project.info?.devServerOrigin ?? null);
  const full = $derived(ws.fullVisit !== null);
  const view = $derived(ws.canvas.view);
  const layout = $derived(ws.layout);
  const compactHeaders = $derived(ws.canvas.viewport.width <= 460);
  const empty: "loading" | "error" | "waiting" | "no-frames" | null = $derived(
    ws.project.status === "error" ? "error"
      : ws.project.status === "loading" || !ws.project.placesReady ? "loading"
      : origin === null ? "waiting"
      : layout.tiles.length === 0 && ws.focusId === null ? "no-frames"
      : null,
  );
  let panning = $state(false);

  // The surface reports its size; everything about fitting and lazy loading follows from it.
  $effect(() => {
    const node = surface;
    if (!node) return;
    const measure = () => { ws.canvas.viewport = { width: node.clientWidth, height: node.clientHeight }; };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  });

  $effect(() => {
    ws.fitOnce();
  });

  $effect(() => {
    ws.refreshLiveTiles();
  });

  // The tile a link led to stays in view while the tiles around it load.
  $effect(() => {
    ws.holdLinkedTile();
  });

  // A tile that left the viewport is unloaded a while later, also when nothing else changes.
  $effect(() => {
    const timer = setInterval(() => ws.refreshLiveTiles(), LIVE_SWEEP_MS);
    return () => clearInterval(timer);
  });

  /** A click on empty canvas, on a tile's bar, or on a page that has not answered and so cannot say it was pressed. */
  function click(tileId: string | null) {
    if (tileId !== null) ws.useTile(tileId);
    else ws.useNothing();
    surface?.focus({ preventScroll: true });
  }
</script>

<main
  bind:this={surface}
  class="surface"
  class:full
  class:panning={!full && (panning || ws.spaceInPage)}
  class:commenting={ws.commentMode}
  tabindex="-1"
  aria-label="Canvas"
  use:canvasInput={{
    view: () => ws.canvas.view,
    pan: (dx, dy) => { if (!full) ws.canvas.pan(dx, dy); },
    zoomAt: (anchor, zoom) => { if (!full) ws.zoomAt(anchor, zoom); },
    click,
    spaceInPage: () => ws.spaceInPage,
    panning: (on) => { panning = on; },
  }}
>
  {#if empty !== null}
    <CanvasEmpty {ws} kind={empty} />
  {:else if origin !== null}
    <div
      class="layer"
      class:still={!full && (panning || ws.spaceInPage || ws.canvas.moving)}
      style:transform={full ? "none" : `translate3d(${view.x}px, ${view.y}px, 0) scale(${view.zoom})`}
      style:--zoom={full ? 1 : view.zoom}
      style:--inv-zoom={full ? 1 : 1 / view.zoom}
    >
      {#each layout.groups as group (group.id)}
        {@const liveOnly = group.id.startsWith("route:")}
        {#if group.lineY !== null}
          <div class="screen-line" style:left="{-view.x / view.zoom}px" style:top="{group.lineY}px" style:width="{ws.canvas.viewport.width / view.zoom}px"></div>
        {/if}
        <div class="group" style:top="{group.y}px" style:height="{group.titleHeight}px" style:left={compactHeaders ? `${(8 - view.x) / view.zoom}px` : undefined}>
          {#if group.brand}
            {@const brandId = group.brand.id}
            <div class="brand-heading" style:max-width={compactHeaders ? `${ws.canvas.viewport.width - 16}px` : undefined}>
              <div class="brand-controls">
                <BrandHeader name={group.title} theme={ws.placeTheme} change={(theme) => ws.setPlaceTheme(theme, group.id)}>
                  {#snippet actions()}
                    {#if viewerStart(ws.project.places, brandId)}
                      <Button.Root size="sm" variant="secondary" onclick={() => ws.openViewer(brandId)}><Button.Icon><Icon name="expand" /></Button.Icon><Button.Label>Open viewer</Button.Label></Button.Root>
                    {/if}
                    <MarksButton {ws} />
                    <ExportMenu {ws} brand={brandId} />
                    {#if ws.agentChat}<MissingMenu {ws} brand={brandId} />{/if}
                  {/snippet}
                </BrandHeader>
              </div>
              {#each group.brand.notices as notice (notice)}<p>{notice}</p>{/each}
            </div>
          {:else}
            <div class="group-inner" class:compact={compactHeaders} style:width={compactHeaders ? `${ws.canvas.viewport.width - 16}px` : undefined}>
              <h2 class:route={liveOnly}>{group.title}</h2>
              {#if liveOnly}
                <span class="live-only">Live only</span>
              {:else if group.id !== ROUTES_GROUP && ws.focusId === null}
                <ScreenPath {ws} screen={group.id} title={group.title} compact={compactHeaders} />
                {#if screenPathOf(ws.project.layout, group.id) !== null}
                  <PageSwitch view={ws.pageViews[group.id] ?? "design"} select={(view) => ws.setPageView(group.id, view)} />
                {/if}
              {/if}
            </div>
          {/if}
        </div>
      {/each}
      {#each layout.frames as frame (frame.plan.sourceId)}
        <FrameHeader {ws} box={frame} />
      {/each}
      {#each layout.tiles as tile (tile.spec.id)}
        <Tile {ws} box={tile} {origin} {full} live={full || ws.liveTileIds.has(tile.spec.id)} />
      {/each}
    </div>
  {/if}
  <CanvasHud {ws} />
  {#if !full && empty === null && !ws.commentDraft && !ws.commentMode}<ResultOnCanvas {ws} />{/if}
  {#if ws.commentDraft}<CommentBox {ws} draft={ws.commentDraft.context} />{/if}
  {#if empty === null || ws.fullView}<ToolDock {ws} hasPages={empty === null} />{/if}
</main>

<style>
  .surface {
    position: relative;
    min-width: 0;
    flex: 1;
    /* Not hidden: that still scrolls when a pin outside the view gets the focus. The camera alone moves the canvas. */
    overflow: clip;
    background: var(--uifn-color-surface-canvas);
    outline: none;
    touch-action: none;
    overscroll-behavior: none;
  }

  .surface.full {
    touch-action: auto;
  }

  .surface.panning {
    cursor: grab;
  }

  .surface.commenting {
    cursor: crosshair;
  }

  .layer {
    position: absolute;
    inset-inline-start: 0;
    inset-block-start: 0;
    transform-origin: 0 0;
    will-change: transform;
  }

  /* While the canvas moves, no page under the pointer may swallow the gesture. */
  .layer.still :global(iframe) {
    pointer-events: none;
  }

  .screen-line {
    position: absolute;
    pointer-events: none;
    height: calc(1px * var(--inv-zoom));
    background: var(--uifn-color-border-strong);
  }

  .group {
    position: absolute;
    inset-inline-start: 0;
  }

  .group-inner {
    position: absolute;
    inset-inline-start: 0;
    inset-block-end: var(--uifn-space-2);
    display: flex;
    align-items: center;
    gap: var(--uifn-space-2);
    transform: scale(var(--inv-zoom));
    transform-origin: 0 100%;
    white-space: nowrap;
  }

  .group-inner.compact h2 { overflow: hidden; text-overflow: ellipsis; }

  .brand-heading {
    position: absolute;
    inset-inline-start: 0;
    inset-block-end: var(--uifn-space-2);
    width: max-content;
    transform: scale(var(--inv-zoom));
    transform-origin: 0 100%;
  }

  .brand-controls {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--uifn-space-2);
  }

  .brand-heading p {
    margin: var(--uifn-space-1) 0 0;
    color: var(--uifn-color-text-muted);
    font-size: var(--uifn-typography-size-xs);
    line-height: 16px;
  }

  h2 {
    margin: 0;
    color: var(--uifn-color-text-muted);
    font-size: var(--uifn-typography-size-xs);
    font-weight: var(--uifn-typography-weight-semibold);
  }

  h2.route {
    font-family: var(--uifn-typography-family-mono);
    text-transform: none;
  }

  .live-only {
    color: var(--uifn-color-text-muted);
    font-size: var(--uifn-typography-size-xs);
  }
</style>
