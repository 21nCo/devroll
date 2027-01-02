<script lang="ts">
  import { Button } from "@uifn/components-svelte/button";
  import { Input } from "@uifn/components-svelte/input";
  import { screenTileId } from "@designplane/core";
  import { threadTitle } from "@devroll/iteration/ui";
  import { anchorFrameId, anchorTileId } from "../canvas/comment";
  import { GONE } from "../places/comments";
  import { screenPathOf } from "../canvas/layout";
  import { pageBlock } from "../canvas/pages";
  import type { Workspace } from "../state/workspace.svelte";
  import Icon from "../ui/Icon.svelte";
  import IconButton from "../ui/IconButton.svelte";
  import { PLACE_ICONS } from "../ui/icons";

  let { ws }: { ws: Workspace } = $props();
  let filter = $state("");
  const query = $derived(filter.trim().toLowerCase());
  const pages = $derived(ws.pages.flatMap((group) => {
    const live = group.frames[0]?.route;
    const path = live?.urlPath ?? screenPathOf(ws.project.layout, group.id);
    const matchesPage = !query || group.title.toLowerCase().includes(query) || path?.toLowerCase().includes(query);
    const frames = group.frames.filter(({ frame, place, rows }) => {
      if (frame) return matchesPage || frame.name.toLowerCase().includes(query);
      return group.brand && place && (matchesPage || place.title.toLowerCase().includes(query)
        || rows[0]?.some((tile) => tile.place?.title.toLowerCase().includes(query)));
    });
    return matchesPage || frames.length ? [{ id: group.id, title: group.title, brand: group.brand, live, path, whole: pageBlock(group)?.sourceId, frames }] : [];
  }));

  const status = $derived.by(() => {
    const bySource = new Map<string, { count: number; working: boolean; answer: boolean }>();
    const working = new Set(ws.threads.working.map(({ id }) => id));
    for (const thread of ws.threads.threads) {
      if (thread.status === "done" || thread.status === "archived") continue;
      const tile = anchorFrameId(thread) ?? anchorTileId(thread)?.split("@")[0];
      if (!tile) continue;
      // A place counts in its scene, an asset on its brand's board.
      const source = ws.placeBlocks.get(tile) ?? tile;
      const state = bySource.get(source) ?? { count: 0, working: false, answer: false };
      state.count += 1;
      state.answer ||= thread.status === "needs-info" || ws.threads.turns.get(thread.id)?.status === "awaiting-approval"
        || (thread.status === "open" && thread.messages.at(-1)?.author.kind === "agent");
      state.working ||= working.has(thread.id) || thread.claim !== null || thread.status === "working";
      bySource.set(source, state);
    }
    return bySource;
  });

  const here = $derived.by(() => {
    if (ws.fullVisit) return ws.fullVisit.sourceId;
    if (ws.focusId) return ws.focusId;
    const y = (ws.canvas.viewport.height / 3 - ws.canvas.view.y) / ws.canvas.view.zoom;
    return (ws.layout.frames.filter((frame) => frame.y <= y).at(-1) ?? ws.layout.frames[0])?.plan.sourceId;
  });

  let dragged = $state<{ id: string; page: string } | null>(null);
  let before = $state<string | null | undefined>(undefined);

  function clearDrag() {
    dragged = null;
    before = undefined;
  }

  function over(event: DragEvent, page: (typeof pages)[number], index: number) {
    if (dragged?.page !== page.id) return;
    event.preventDefault();
    const { top, height } = (event.currentTarget as HTMLElement).getBoundingClientRect();
    before = page.frames[event.clientY < top + height / 2 ? index : index + 1]?.sourceId ?? null;
  }

  function drop(event: DragEvent, page: string) {
    if (dragged?.page !== page || before === undefined) return;
    event.preventDefault();
    void ws.placeFrame(dragged.id, before);
    clearDrag();
  }
</script>

{#snippet threadCount(source: string | undefined)}
  {@const state = source === undefined ? undefined : status.get(source)}
  {#if state}
    <span class="inline-flex shrink-0 items-center gap-1 text-xs tabular-nums {state.answer ? 'text-accent-text' : 'text-muted'}">
      {#if state.working}<Icon name="spinner" size={14} spin label="An agent is working" />{/if}
      {#if state.answer}<Icon name="chat" size={14} label="Needs your answer" />{:else if !state.working}<Icon name="comment" size={14} label="Open comments" />{/if}
      {state.count}
    </span>
  {/if}
{/snippet}

<nav class="outline" aria-label="Pages and frames">
  <div class="p-2">
    <Input.Root type="search" placeholder="Find a page" aria-label="Find a page or frame"
      value={filter} oninput={(event: Event) => { filter = (event.currentTarget as HTMLInputElement).value; }} />
  </div>
  <div class="min-h-0 flex-1 overflow-y-auto px-2 pb-4">
    {#each pages as page (page.id)}
      {@const place = page.live?.id ?? screenTileId(page.id)}
      <section class="mt-2">
        <Button.Root size="sm" variant="ghost" class="outline-row" data-here={(ws.outlinePlace === null ? here === page.whole : ws.outlinePlace === place) || undefined} onclick={() => ws.reveal(page.id)}>
          {#if page.path}<span class="truncate font-mono text-xs font-semibold">{page.path}</span>{/if}
          {#if page.live}
            <span class="ms-auto shrink-0 text-xs font-normal text-muted">Live only</span>
          {:else}
            <span class={page.path ? "truncate font-normal text-muted" : "truncate font-semibold"}>{page.title}</span>
            {#if !page.path && !page.brand}<span class="ms-auto shrink-0 text-xs font-normal text-muted">No path</span>{/if}
          {/if}
          {@render threadCount(page.whole)}
        </Button.Root>
        {#each page.frames as frame, index (frame.sourceId)}
          {@const movable = query === "" && !!(frame.move?.up || frame.move?.down)}
          {@const name = frame.frame?.name ?? frame.place?.title ?? frame.sourceId}
          {@const variants = frame.variantSlot?.variants.length ?? 0}
          <div class="frame-row" role="group" aria-label={name} draggable={movable}
            data-dragged={dragged?.id === frame.sourceId || undefined}
            data-drop={dragged?.page !== page.id || before === undefined ? undefined : before === frame.sourceId ? "before" : before === null && index === page.frames.length - 1 ? "after" : undefined}
            ondragstart={(event) => {
              dragged = { id: frame.sourceId, page: page.id };
              event.dataTransfer?.setData("text/plain", name);
              if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
            }}
            ondragover={(event) => over(event, page, index)} ondrop={(event) => drop(event, page.id)} ondragend={clearDrag}>
            <Button.Root size="sm" variant="ghost" class="outline-row outline-frame" data-here={(ws.outlinePlace ?? here) === frame.sourceId || undefined} onclick={() => ws.reveal(frame.sourceId)}>
              {#if frame.scene}<Icon name={PLACE_ICONS[frame.scene.icon]} size={14} />{/if}
              <span class:truncate={!frame.place} class:whitespace-normal={!!frame.place} class:text-start={!!frame.place}>{name}</span>
              <span class="ms-auto inline-flex items-center gap-2 text-muted">
                {#if variants > 1}<span class="text-xs tabular-nums max-lg:hidden">{variants} variants</span>{/if}
                {@render threadCount(frame.sourceId)}
              </span>
            </Button.Root>
            {#if movable}
              <span class="moves">
                <IconButton label="Move {name} up" icon="arrowUp" disabled={!frame.move?.up} onclick={() => void ws.moveFrame(frame.sourceId, -1)} />
                <IconButton label="Move {name} down" icon="arrowDown" disabled={!frame.move?.down} onclick={() => void ws.moveFrame(frame.sourceId, 1)} />
              </span>
            {/if}
          </div>
        {/each}
      </section>
    {:else}
      <p class="m-0 px-2 py-3 text-sm text-muted">{query ? "No matching pages or frames." : "No pages yet."}</p>
    {/each}
    {#each ws.gonePlaces as gone (gone.source)}
      <section class="mt-4 px-2" aria-label={gone.name}>
        <h2 class="m-0 py-1 text-xs font-semibold text-muted">{gone.name}</h2>
        <p class="m-0 text-xs text-muted">{GONE}</p>
        {#each gone.threads as thread (thread.id)}
          <Button.Root size="sm" variant="ghost" class="outline-row" onclick={() => ws.openThread(thread.id)}>
            <Icon name="comment" size={14} /><span class="truncate font-normal">{threadTitle(thread)}</span>
          </Button.Root>
        {/each}
      </section>
    {/each}
    {#if ws.hidden.length > 0}
      <section class="mt-4">
        <h2 class="m-0 px-2 py-1 text-xs font-normal text-muted">Hidden</h2>
        {#each ws.hidden as hidden (hidden.id)}
          <Button.Root size="sm" variant="ghost" class="outline-row outline-frame" aria-label="Show {hidden.name}" onclick={() => void ws.unhide(hidden.id)}>
            <span class="truncate text-muted">{hidden.name}</span><span class="ms-auto text-accent-text">Show</span>
          </Button.Root>
        {/each}
      </section>
    {/if}
  </div>
  <div class="border-t border-line p-2">
    <Button.Root size="sm" variant="ghost" class="outline-row" onclick={() => { ws.addRouteOpen = true; }}><Icon name="plus" /><span class="truncate">Show a live page</span></Button.Root>
  </div>
</nav>

<style>
  .outline {
    display: flex;
    width: calc(var(--uifn-space-12) * 4.75);
    min-height: 0;
    flex: none;
    flex-direction: column;
    border-inline-end: 1px solid var(--uifn-color-border-default);
    background: var(--uifn-color-surface-depth-1);
  }

  @media (max-width: 960px) {
    .outline { width: 164px; }
  }

  .outline :global(.outline-row) { width: 100%; justify-content: flex-start; gap: var(--uifn-space-2); }
  .outline :global(.outline-frame) { padding-inline-start: var(--uifn-space-5); font-weight: normal; }
  .outline :global(.outline-row[data-here]) { background: var(--uifn-color-accent-subtle); color: var(--uifn-color-accent-text); }
  .frame-row { position: relative; }
  .frame-row[draggable="true"] { cursor: grab; }
  .frame-row[data-dragged] { opacity: 0.45; }
  .frame-row[data-drop]::after {
    position: absolute;
    height: 2px;
    border-radius: var(--uifn-radius-full);
    background: var(--uifn-color-accent-solid);
    content: "";
    inset-inline: var(--uifn-space-4) 0;
    inset-block-start: -1px;
    pointer-events: none;
  }
  .frame-row[data-drop="after"]::after { inset-block: auto -1px; }

  .moves {
    position: absolute;
    display: inline-flex;
    border-radius: var(--uifn-radius-md);
    background: var(--uifn-color-surface-sunken);
    opacity: 0;
    pointer-events: none;
    inset-block: 0;
    inset-inline-end: 0;
  }
  .frame-row:hover .moves, .frame-row:focus-within .moves { opacity: 1; pointer-events: auto; }
  .frame-row[data-dragged] .moves { visibility: hidden; }

  @media (max-width: 900px) {
    .outline { width: min(23vw, calc(var(--uifn-space-12) * 3.5)); }
  }
</style>
