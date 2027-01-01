<script lang="ts">
  import type { CaptureChildMessage, FullPageViewport, PageInputMessage, PagePart, PinsWanted } from "@designplane/core";
  import { untrack } from "svelte";
  import { connectTile, TILE_SANDBOX, tileAddress, type TileConnection } from "../lib/capture";
  import type { Workspace } from "../state/workspace.svelte";
  import Icon from "../ui/Icon.svelte";
  import IconButton from "../ui/IconButton.svelte";
  import { isPhone, type TileBox } from "./layout";
  import { followScreenLinks } from "./navigate";
  import { screenOfLive } from "./pages";
  import { ownerIsIn } from "./pick";
  import { followPageInput } from "./page-input";
  import { createTileController } from "./tile-machine";
  import { PLACE_ICONS } from "../ui/icons";
  import { assetType } from "../places/ask";
  import BoardMarks from "../places/BoardMarks.svelte";
  import PageMarks from "../places/PageMarks.svelte";
  import VersionMenu from "../places/VersionMenu.svelte";
  import { wheelZoom } from "./view";

  let { ws, box, origin, live, full = false, viewer = false }: {
    ws: Workspace;
    box: TileBox;
    /** Origin of the project's dev server. */
    origin: string;
    /** Whether this tile keeps a loaded iframe. */
    live: boolean;
    full?: boolean;
    /** In the viewer the page lies still at its real size: wheel, keys and clicks belong to what is around it, but while something is picked. */
    viewer?: boolean;
  } = $props();

  // The box is a new object after every layout pass, so everything long-lived hangs off plain values.
  const spec = $derived(box.spec);
  const id = $derived(spec.id);
  const frameId = $derived(spec.frameId);
  const place = $derived(spec.place);
  const asset = $derived(spec.asset);
  const pluginTile = $derived(place ?? asset);
  const runtime = $derived(ws.tiles.runtime(id));
  const status = $derived(runtime.status);
  const pins = $derived(ws.pins.get(id) ?? []);
  const active = $derived(ws.activeTileId === id);
  const selected = $derived(ws.selectedTileId === id);
  const flashed = $derived(ws.flashTileId === id);
  // A page takes the pointer by itself, so the first click already works in it. One that has not answered waits for a
  // click: the canvas could not tell that it was pressed, nor scroll over it.
  const takesInput = $derived((viewer ? ws.commentMode && status === "ready" : full || (pluginTile ? status === "ready" : active || ws.commentMode || status === "ready") && !ws.canvas.moving && !ws.spaceInPage));
  /** The element picked here that waits for its message. */
  const context = $derived(ws.commentDraft?.context ?? ws.pendingContext);
  const picked = $derived(context?.surface?.tileId === id ? context.target?.boundingBox ?? null : null);
  const scroll = $derived(full ? ws.fullScroll[id] : undefined);
  const liveScreen = $derived(screenOfLive(spec.sourceId));
  const working = $derived(frameId !== null && ws.threads.workingFrames.has(frameId));
  const title = $derived([spec.name, full ? "Full width" : `${spec.width}`, spec.variantLabel].filter(Boolean).join(" · "));

  let reloads = $state(0);
  // A new address, with a new nonce, only when the page, its variants or the reload count changes.
  const addressKey = $derived(live ? JSON.stringify([origin, spec.urlPath, spec.variants, pluginTile?.revision, reloads, full ? ws.fullEpoch : null]) : null);
  const address = $derived.by(() => (addressKey === null ? null : untrack(() => tileAddress(spec, origin))));

  let iframe = $state<HTMLIFrameElement>();
  /** What the page of a place measured on itself. */
  let parts = $state.raw<readonly PagePart[]>([]);
  /** Where the page of a place has the elements of its comments. */
  let found = $state.raw<ReadonlyMap<string, { x: number; y: number }>>(new Map());
  const wanted = $derived(JSON.stringify([...new Set(pins.flatMap(({ selector }) => selector ?? []))].slice(0, 100)));

  function received(message: CaptureChildMessage) {
    if (message.type === "escape") {
      iframe?.closest("main")?.focus({ preventScroll: true });
      if (full) ws.escape();
      else ws.releaseTile();
      return;
    }
    if (message.type !== "picked" && message.type !== "pick-cancelled") return;
    if (message.type === "picked" && (!iframe || !ownerIsIn(iframe))) return;
    // The click or key happened inside the page, which now holds the keyboard; the canvas takes it back.
    iframe?.closest("main")?.focus({ preventScroll: true });
    if (message.type === "picked" && ws.picking !== null) void ws.picked(spec, message);
    else ws.setCommentMode(false);
  }

  function pageInput(input: PageInputMessage) {
    // Nothing in a place leads anywhere.
    if (pluginTile && (input.type === "link" || input.type === "location")) return;
    switch (input.type) {
      case "marks":
        parts = place ? input.parts : [];
        return;
      case "pins":
        found = new Map(input.pins.map(({ selector, x, y }) => [selector, { x, y }]));
        return;
      case "press":
        // Nothing in a place takes a key, so the canvas keeps them all.
        if (pluginTile) iframe?.closest("main")?.focus({ preventScroll: true });
        return ws.useTile(id);
      case "scroll":
        if (full) ws.recordFullScroll(id, { x: input.x, y: input.y });
        return;
      case "shortcut":
        if (input.action === "full-width") ws.openFullWidth(spec);
        if (input.action === "full-view") ws.setFullView(!ws.fullView);
        if (input.action === "comment" && full) ws.setPicking(ws.picking === "comment" ? null : "comment");
        if (input.action === "select" && full) ws.setPicking(ws.picking === "select" ? null : "select");
        return;
      case "location":
        // A page that redirects by itself must not take the owner away from the canvas.
        if (!full && !active) return;
        iframe?.closest("main")?.focus({ preventScroll: true });
        return ws.followPath(spec, input.path, true);
      case "space":
        if (!full) ws.spaceInPage = input.held;
        return;
      case "link":
        // The click happened inside the page, which now holds the keyboard; the canvas takes it back.
        iframe?.closest("main")?.focus({ preventScroll: true });
        return ws.followPath(spec, input.path);
      case "wheel": {
        if (full) return;
        if (viewer) {
          if (!input.zoom) iframe?.closest("main")?.scrollBy(input.deltaX, input.deltaY);
          return;
        }
        if (!input.zoom) return ws.canvas.pan(-input.deltaX, -input.deltaY);
        const { x, y, zoom } = ws.canvas.view;
        ws.zoomAt({ x: x + (box.x + input.x) * zoom, y: y + (box.y + box.headerHeight + input.y) * zoom }, wheelZoom(zoom, input.deltaY));
      }
    }
  }

  $effect(() => {
    const node = iframe;
    const current = address;
    const tile = id;
    const frame = frameId;
    if (!node || !current) return;
    return untrack(() => {
      let connection: TileConnection | null = null;
      let restored = false;
      let answered = false;
      parts = [];
      found = new Map();
      const controller = createTileController({
        initial: ws.tiles.runtime(tile),
        onChange: (state) => {
          if (state.status === "loading") restored = false;
          ws.tiles.update(tile, frame, state);
          if (state.status === "ready") answered = true;
          // A dev server that is still preparing its packages answers a page's scripts with an error, once.
          if (state.status !== "disconnected" || answered || document.activeElement === node || ws.tiles.retried.has(tile)) return;
          ws.tiles.retried.add(tile);
          reloads += 1;
        },
        sendHello: () => connection?.send({ type: "hello" }),
      });
      connection = connectTile(node, origin, current.nonce, (message) => {
        controller.receive(message);
        if (full && message.type === "ready" && !restored) {
          restored = true;
          const saved = ws.fullScroll[tile];
          let anchor = saved ? "" : spec.urlPath.split("#", 2)[1] ?? "";
          try { anchor = decodeURIComponent(anchor); } catch { /* Match the anchor as written. */ }
          const viewport: FullPageViewport = { type: "full-viewport", x: saved?.x ?? 0, y: saved?.y ?? 0, anchor: anchor || null };
          node.contentWindow?.postMessage({ dp: 1, nonce: current.nonce, ...viewport }, origin);
        }
        received(message);
      });
      const detach = ws.tiles.attach(tile, connection);
      const unfollow = followScreenLinks(node, origin, current.nonce, (link) => {
        // The click happened inside the page, which now holds the keyboard; the canvas takes it back.
        node.closest("main")?.focus({ preventScroll: true });
        ws.followLink(spec, link);
      });
      const unheard = followPageInput(node, origin, current.nonce, pageInput);
      const loaded = () => controller.loaded();
      node.addEventListener("load", loaded);
      controller.mount();
      return () => {
        node.removeEventListener("load", loaded);
        detach();
        unfollow();
        unheard();
        ws.spaceInPage = false;
        controller.unmount();
        connection?.dispose();
      };
    });
  });

  // Every connected page is told whether a click picks an element or belongs to the page.
  $effect(() => {
    if (status === "ready") ws.tiles.send(id, { type: ws.commentMode ? "pick-start" : "pick-stop" });
  });

  // The page of a place is asked where the elements of its comments are: in the viewer it can be narrower than in its scene.
  $effect(() => {
    if (status !== "ready" || !address || wanted === "[]") return;
    const message: PinsWanted = { type: "pins-wanted", selectors: JSON.parse(wanted) as string[] };
    iframe?.contentWindow?.postMessage({ dp: 1, nonce: address.nonce, ...message }, origin);
  });
</script>

<article
  class="tile"
  class:selected
  class:active
  class:full
  class:flashed
  class:plugin-window={!!pluginTile}
  class:phone={isPhone(spec)}
  style:left="{box.x}px"
  style:top="{box.y}px"
  style:width="{box.width}px"
  style:height="{box.height}px"
  style:--tile-width={box.width}
  aria-label={title}
>
  {#if box.headerHeight > 0}
    <header class="bar" style:height="{box.headerHeight}px">
      <div class="bar-inner" data-tile={id}>
        {#if asset}
          <span class="asset-title">{asset.title}</span>
          {#if spec.name !== asset.title}<span class="size">For {asset.theme}</span>{/if}
          <span class="size">{spec.width} × {asset.height}</span>
          <VersionMenu {ws} brand={asset.brand} type={asset.type} plugin={asset.plugin} />
        {:else if place}
          {#if place.icon}<span class="place-icon"><Icon name={PLACE_ICONS[place.icon]} size={14} /></span>{/if}
          <span class="place-title">{viewer ? spec.variantLabel : place.title}</span>
        {:else if !full}
          <span class="meta">{spec.width}</span>
        {/if}
        {#if liveScreen !== null}<span class="variant">Live</span>{:else if spec.paired}<span class="kind">Design</span>{/if}
        {#if working}
          <span class="working" role="status" aria-label="An agent is working on this frame"></span>
        {/if}
        {#if !full && !asset}
          <span class="actions">
            {#if address}
              <a class="dp-icon-button" href={address.href} target="_blank" rel="noreferrer" aria-label="Open {title} in a new tab">
                <Icon name="open" />
              </a>
            {/if}
            <IconButton label="Reload" icon="reload" disabled={!live} onclick={() => { reloads += 1; }} />
            <IconButton label="Copy a screenshot" icon="camera" onclick={() => void ws.copyScreenshot(spec)} />
          </span>
        {/if}
      </div>
    </header>
  {/if}

  <div class="page" style:height="{box.pageHeight}px" style:border-radius={place?.corners ? `${place.corners}px` : undefined}>
    {#if address}
      {#key address.src}
        <iframe
          bind:this={iframe}
          class:inert={!takesInput}
          title={title}
          src={address.src}
          width={spec.width}
          height={box.pageHeight}
          sandbox={TILE_SANDBOX}
          referrerpolicy="no-referrer"
        ></iframe>
      {/key}
    {/if}

    {#if ws.placeMarks && status === "ready" && parts.length > 0}
      <PageMarks {parts} width={spec.width} height={box.pageHeight} fileSize={(type) => assetType(ws.project.places, type, spec.place?.pluginName)} />
    {/if}

    {#if !takesInput}
      <div class="shield" data-tile={id}></div>
    {/if}

    {#if !live}
      <p class="state">Loads when it comes into view</p>
    {:else if !address}
      <div class="banner danger" role="alert"><p>This tile's address is not valid: check the path and the variant names.</p></div>
    {:else if status === "loading"}
      <p class="state" role="status"><Icon name="spinner" spin /> Loading</p>
    {:else if status === "disconnected" && place}
      <div class="banner" role="status">
        <p><strong>This place of {place.plugin} did not answer.</strong> Reload the tile. If that does not help, add the plugin again: <code>npx designplane plugin add</code> with its folder.</p>
      </div>
    {:else if status === "disconnected"}
      <div class="banner" role="status">
        <p><strong>This page did not connect.</strong> In SvelteKit add <code>import '@designplane/vite/client'</code> to <code>src/hooks.client.ts</code>.</p>
        <p>An app that sends <code>frame-ancestors</code> or <code>X-Frame-Options</code> cannot be shown in a tile.</p>
      </div>
    {:else if runtime.error}
      <div class="banner danger" role="alert"><p>{runtime.error}</p></div>
    {/if}

    {#if picked}
      <div class="picked" style:left="{picked.x - (scroll?.x ?? 0)}px" style:top="{picked.y - (scroll?.y ?? 0)}px" style:width="{picked.width}px" style:height="{picked.height}px"></div>
    {/if}

    {#each pins as pin (pin.threadId)}
      {@const at = (pin.selector === undefined ? undefined : found.get(pin.selector)) ?? pin}
      {@const x = Math.min(Math.max(0, at.x), box.width) - (scroll?.x ?? 0)}
      {@const y = Math.min(Math.max(0, at.y), pin.selector === undefined ? Infinity : box.pageHeight) - (scroll?.y ?? 0)}
      {@const screenY = y * (full ? 1 : ws.canvas.view.zoom)}
      <button
        type="button"
        class="pin"
        class:nearTop={screenY >= 0 && screenY < 24}
        class:done={pin.done}
        class:highlighted={ws.highlightedThreadId === pin.threadId}
        style:left="{x}px"
        style:top="{y}px"
        aria-label="Open comment {pin.number}"
        onclick={() => ws.openThread(pin.threadId)}
      >{pin.number}</button>
    {/each}
  </div>
  {#if asset?.marks}<BoardMarks marks={asset.marks} width={spec.width} height={asset.height} />{/if}
  {#if place?.finding && !viewer}<p class="finding"><Icon name="warning" size={14} /><span>{place.finding}</span></p>{/if}
</article>

<style>
  .tile {
    position: absolute;
  }

  /* The bar keeps its size on screen at every zoom: it is laid out at the tile's on-screen width and scaled back. */
  .bar {
    position: absolute;
    inset-inline-start: 0;
    inset-block-start: 0;
    z-index: var(--z-tile-header);
  }

  .bar-inner {
    position: absolute;
    inset-inline-start: 0;
    inset-block-end: 0;
    display: flex;
    width: calc(var(--tile-width) * var(--zoom) * 1px);
    height: 1.75rem;
    align-items: center;
    gap: var(--uifn-space-2);
    transform: scale(var(--inv-zoom));
    transform-origin: 0 100%;
    container-type: inline-size;
    color: var(--uifn-color-text-muted);
    font-size: var(--uifn-typography-size-xs);
    white-space: nowrap;
  }

  .meta,
  .asset-title,
  .kind,
  .variant,
  .working {
    flex: none;
  }

  .asset-title,
  .place-title { color: var(--uifn-color-text-primary); }

  .place-icon { display: inline-flex; }

  .meta {
    font-variant-numeric: tabular-nums;
  }

  .variant {
    padding: 0 var(--uifn-space-1);
    border-radius: var(--uifn-radius-sm);
    background: var(--uifn-color-accent-subtle);
    color: var(--uifn-color-accent-text);
  }

  .working {
    width: var(--uifn-space-2);
    height: var(--uifn-space-2);
    flex: none;
    border-radius: var(--uifn-radius-full);
    background: var(--uifn-color-accent-solid);
    animation: dp-pulse 1.4s ease-in-out infinite;
  }

  .actions {
    display: flex;
    flex: none;
    margin-inline-start: auto;
    opacity: 0;
  }

  .tile:hover .actions,
  .tile:focus-within .actions,
  .selected .actions {
    opacity: 1;
  }

  @container (max-width: 260px) {
    .actions {
      display: none;
    }

    .plugin-window .actions {
      position: absolute;
      inset-inline-end: 0;
      display: flex;
      border-radius: var(--uifn-radius-sm);
      background: var(--uifn-color-surface-raised);
    }
  }

  /* A phone's name wraps between its words, upwards: the layout keeps the room for its lines. */
  .phone .bar-inner { height: auto; min-height: 1.75rem; }
  .phone .place-title { line-height: 1.1; white-space: normal; }

  /* The size of a small asset gives way to its name. */
  @container (max-width: 9rem) {
    .size { display: none; }
  }

  @container (max-width: 6rem) {
    .phone .place-icon { display: none; }
  }

  @container (max-width: 96px) {
    .meta {
      display: none;
    }
  }

  .page {
    position: absolute;
    inset-inline: 0;
    inset-block-end: 0;
    overflow: hidden;
    background: var(--uifn-color-surface-raised);
    /* The outline is one pixel on screen at every zoom; a canvas-unit line would be drawn in part when zoomed out. */
    box-shadow: 0 0 0 calc(1px * var(--inv-zoom)) var(--uifn-color-border-default);
  }

  .plugin-window .state,
  .plugin-window .banner {
    inset-inline-end: auto;
    box-sizing: border-box;
    width: calc(100% * var(--zoom, 1));
    font-size: var(--uifn-typography-size-xs);
    transform: scale(var(--inv-zoom, 1));
    transform-origin: 0 0;
  }

  .plugin-window .state { inset-block-start: calc(var(--uifn-space-4) * var(--inv-zoom, 1)); }

  .full .page {
    overflow: clip;
  }

  .selected:not(.full) .page {
    box-shadow: 0 0 0 calc(2px * var(--inv-zoom)) var(--uifn-color-accent-border);
  }

  .active:not(.full) .page {
    box-shadow: 0 0 0 calc(2px * var(--inv-zoom)) var(--uifn-color-accent-solid);
  }

  /* A link in another tile led here: a ring that fades, so the eye finds the tile the canvas moved to. */
  .flashed .page {
    animation: dp-tile-flash 1.6s ease-out;
  }

  @keyframes dp-tile-flash {
    0%, 40% {
      box-shadow: 0 0 0 calc(6px * var(--inv-zoom)) var(--uifn-color-accent-solid);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .flashed .page {
      animation-duration: 0.01s;
    }
  }

  iframe {
    display: block;
    border: 0;
    background: var(--uifn-color-surface-raised);
  }

  iframe.inert {
    pointer-events: none;
  }

  .shield {
    position: absolute;
    inset: 0;
    z-index: var(--z-tile-shield);
  }

  .state {
    position: absolute;
    inset-inline: 0;
    inset-block-start: var(--uifn-space-12);
    display: flex;
    align-items: center;
    justify-content: center;
    gap: var(--uifn-space-2);
    margin: 0;
    color: var(--uifn-color-text-muted);
    pointer-events: none;
  }

  .banner {
    position: absolute;
    inset-inline: 0;
    inset-block-start: 0;
    display: grid;
    gap: var(--uifn-space-1);
    padding: var(--uifn-space-3) var(--uifn-space-4);
    border-block-end: 1px solid var(--uifn-color-border-default);
    background: var(--uifn-color-surface-depth-1);
    color: var(--uifn-color-text-primary);
    pointer-events: none;
  }

  .banner.danger {
    border-block-end-color: var(--uifn-color-danger-border);
    background: var(--uifn-color-danger-subtle);
  }

  .banner p {
    margin: 0;
  }

  .banner code {
    font-size: 0.92em;
  }

  /* Under the window, at the size of a label. The layout keeps its lines free, and room beside it for its longest word. */
  .finding {
    position: absolute;
    top: calc(100% + var(--uifn-space-1) * var(--inv-zoom));
    left: 0;
    display: flex;
    width: calc(var(--tile-width) * var(--zoom) * 1px);
    min-width: min-content;
    align-items: flex-start;
    gap: var(--uifn-space-1);
    margin: 0;
    color: var(--uifn-color-text-primary);
    font-size: var(--uifn-typography-size-xs);
    line-height: 18px;
    transform: scale(var(--inv-zoom));
    transform-origin: 0 0;
  }

  .finding span {
    text-wrap: balance;
  }

  .finding :global(svg) {
    flex: none;
    margin-block-start: 2px;
    color: var(--uifn-color-warning-solid);
  }

  /* Two pixels on screen at every zoom, just outside the element. */
  .picked {
    position: absolute;
    z-index: var(--z-pins);
    border-radius: calc(var(--uifn-radius-sm) * var(--inv-zoom));
    outline: calc(2px * var(--inv-zoom)) solid var(--uifn-color-accent-solid);
    outline-offset: calc(2px * var(--inv-zoom));
    pointer-events: none;
  }

  .pin {
    position: absolute;
    z-index: var(--z-pins);
    display: inline-flex;
    min-width: var(--uifn-space-6);
    height: var(--uifn-space-6);
    align-items: center;
    justify-content: center;
    padding: 0 var(--uifn-space-1);
    border: 2px solid var(--uifn-color-surface-raised);
    border-radius: var(--uifn-radius-full) var(--uifn-radius-full) var(--uifn-radius-full) 0;
    background: var(--uifn-color-accent-solid);
    box-shadow: var(--uifn-elevation-shadow-sm);
    color: var(--uifn-color-accent-contrast);
    cursor: pointer;
    font-size: var(--uifn-typography-size-xs);
    font-weight: var(--uifn-typography-weight-semibold);
    line-height: 1;
    /* The square corner sits on the target's top-left corner; the pin keeps its size on screen. */
    transform: scale(var(--inv-zoom)) translate(0, -100%);
    transform-origin: 0 0;
  }

  .pin.nearTop {
    transform: scale(var(--inv-zoom));
    border-radius: 0 var(--uifn-radius-full) var(--uifn-radius-full) var(--uifn-radius-full);
  }

  .pin.done {
    background: var(--uifn-color-surface-depth-3);
    color: var(--uifn-color-text-primary);
  }

  .pin.highlighted {
    outline: 2px solid var(--uifn-color-accent-solid);
    outline-offset: 2px;
  }
</style>
