<script lang="ts">
  import { Variants } from "@iterbar/svelte";
  import { tick } from "svelte";
  import type { Review } from "../lib/review.svelte";
  import ReviewHeader from "./ReviewHeader.svelte";
  import ItemList from "./ItemList.svelte";
  import ItemDetail from "./ItemDetail.svelte";
  import JsonDrawer from "./JsonDrawer.svelte";
  import SubmitSheet from "./SubmitSheet.svelte";
  import SubmittedPanel from "./SubmittedPanel.svelte";
  import RoadmapGraph from "./RoadmapGraph.svelte";
  import Timeline from "./Timeline.svelte";
  import Icon from "./Icon.svelte";
  let { review }: { review: Review } = $props();

  let json = $state(false);
  let bandTab = $state<"graph" | "timeline">("graph");
  let bandOpen = $state(true);
  let view = $state<"list" | "graph" | "timeline">("list");
  let drawerOpen = $state(false);
  const hasVisuals = $derived(!!review.request.visuals?.length);

  // The whole page scrolls. The list and detail (or the canvas) pin under the bar at full height,
  // and scroll inside only once pinned, so the wheel moves the page first.
  let pinEl: HTMLElement | undefined = $state();
  let pinned = $state(false);
  const scroller = () => pinEl?.closest("main") as HTMLElement | null;
  function measure() {
    if (!pinEl) return;
    pinned = pinEl.getBoundingClientRect().top <= parseFloat(getComputedStyle(pinEl).top) + 1;
  }
  $effect(() => {
    const sc = scroller();
    if (!sc) return;
    measure();
    sc.addEventListener("scroll", measure, { passive: true });
    window.addEventListener("resize", measure);
    return () => { sc.removeEventListener("scroll", measure); window.removeEventListener("resize", measure); };
  });
  function pinToTop() {
    const sc = scroller();
    if (!sc || !pinEl) return;
    const gap = pinEl.getBoundingClientRect().top - parseFloat(getComputedStyle(pinEl).top);
    if (gap > 1) sc.scrollBy({ top: gap, behavior: "smooth" });
  }

  async function pick(id: string) {
    review.selected = id;
    drawerOpen = true;
    await tick();
    const card = document.getElementById(`card-${id}`);
    if (card) card.scrollIntoView({ behavior: "smooth", block: "start" });
    else pinToTop();
  }

  function onkey(e: KeyboardEvent) {
    const t = e.target as HTMLElement;
    if (t.closest("textarea, input, [contenteditable]") || e.metaKey || e.ctrlKey || e.altKey) return;
    const ids = review.items.map((i) => i.id);
    const at = ids.indexOf(review.selected);
    if (e.key === "j") review.selected = ids[Math.min(ids.length - 1, at + 1)]!;
    else if (e.key === "k") review.selected = ids[Math.max(0, at - 1)]!;
    else if (e.key === "a" && !review.submitted) {
      review.decide(review.selected, review.current.recommended);
      const n = review.next();
      if (n) review.selected = n;
    } else return;
    e.preventDefault();
  }
</script>

<svelte:window onkeydown={onkey} />

{#snippet graphStyle()}
  <div class="vslot">
    <Variants
      slot="graph-style"
      variants={{ lanes: { snippet: lanes }, flow: { snippet: flowGraph } }}
      default="lanes"
      descriptions={{
        lanes: "Release swimlanes: every move sits in its release row; accept turns it solid, keep-where-it-is drops it to the bottom lane",
        flow: "Dependency flow: only moves with Linear blocking links, blockers left and unblocked work right",
      }}
    />
  </div>
{/snippet}
{#snippet lanes()}<RoadmapGraph {review} mode="lanes" onpick={pick} />{/snippet}
{#snippet flowGraph()}<RoadmapGraph {review} mode="flow" onpick={pick} />{/snippet}

{#snippet visualBand()}
  <section class="band" class:closed={!bandOpen}>
    <div class="bandhead">
      <div class="seg" role="tablist">
        <button role="tab" aria-selected={bandTab === "graph"} class:on={bandTab === "graph"} onclick={() => { bandTab = "graph"; bandOpen = true; }}><Icon name="graph" size={14} /> Dependency graph</button>
        <button role="tab" aria-selected={bandTab === "timeline"} class:on={bandTab === "timeline"} onclick={() => { bandTab = "timeline"; bandOpen = true; }}><Icon name="timeline" size={14} /> Timeline by release</button>
      </div>
      <span class="xs muted">Click a move to open it. Decisions colour it here.</span>
      <span class="grow"></span>
      <button class="btn ghost sm" onclick={() => (bandOpen = !bandOpen)}>{bandOpen ? "Collapse" : "Expand"}</button>
    </div>
    {#if bandOpen}
      <div class="bandbody">
        {#if bandTab === "graph"}{@render graphStyle()}{:else}<Timeline {review} onpick={pick} />{/if}
      </div>
    {/if}
  </section>
{/snippet}

{#snippet splitLayout()}
  <div class="split pin" class:pinned class:withjson={json} bind:this={pinEl}>
    <ItemList {review} />
    <div class="detailpane">
      <ItemDetail {review} item={review.current} />
    </div>
    {#if json}<JsonDrawer {review} onclose={() => (json = false)} />{/if}
  </div>
{/snippet}

{#snippet stackLayout()}
  <div class="stack" class:withjson={json}>
    <div class="cards">
      {#each review.request.groups ?? [] as g (g.id)}
        {@const its = review.items.filter((i) => i.group === g.id)}
        <h3 class="ghead"><span>{g.title}</span><span class="xs faint">{its.filter((i) => review.decisions[i.id]).length} of {its.length} decided</span></h3>
        {#each its as it (it.id)}
          <div id="card-{it.id}" class="card k-{review.decisions[it.id]?.kind ?? (review.isStale(it.id) ? 'stale' : 'open')}" class:sel={review.selected === it.id} role="presentation" onclick={() => (review.selected = it.id)}>
            {#if review.selected === it.id}
              <ItemDetail {review} item={it} sticky={false} />
            {:else}
              <ItemDetail {review} item={it} sticky={false} showEvidence={false} />
            {/if}
          </div>
        {/each}
      {/each}
    </div>
    {#if json}<JsonDrawer {review} onclose={() => (json = false)} />{/if}
  </div>
{/snippet}

{#snippet layoutSlot()}
  <div class="vslot fill">
    <Variants
      slot="layout"
      variants={{ split: { snippet: splitLayout }, stack: { snippet: stackLayout } }}
      default="split"
      descriptions={{
        split: "List with side detail: items grouped on the left with decision marks, the selected item and its buttons on the right",
        stack: "Single column of cards: every item open in place with its buttons; the selected card also shows its evidence",
      }}
    />
  </div>
{/snippet}

{#snippet visualsBandFirst()}
  {@render visualBand()}
  {@render layoutSlot()}
{/snippet}

{#snippet visualsAsViews()}
  <div class="viewbar">
    <div class="seg" role="tablist">
      <button role="tab" aria-selected={view === "list"} class:on={view === "list"} onclick={() => (view = "list")}><Icon name="list" size={14} /> List</button>
      <button role="tab" aria-selected={view === "graph"} class:on={view === "graph"} onclick={() => (view = "graph")}><Icon name="graph" size={14} /> Graph</button>
      <button role="tab" aria-selected={view === "timeline"} class:on={view === "timeline"} onclick={() => (view = "timeline")}><Icon name="timeline" size={14} /> Timeline</button>
    </div>
    <span class="xs muted">{view === "list" ? "Decide item by item." : "Pick a move: it opens in the drawer on the right."}</span>
  </div>
  {#if view === "list"}
    {@render layoutSlot()}
  {:else}
    <div class="canvas pin" class:pinned class:drawer={drawerOpen} bind:this={pinEl}>
      <div class="canvasbody">{#if view === "graph"}{@render graphStyle()}{:else}<Timeline {review} onpick={pick} />{/if}</div>
      {#if drawerOpen}
        <aside class="itemdrawer">
          <div class="row"><span class="grow"></span><button class="btn ghost sm" onclick={() => (drawerOpen = false)} aria-label="Close"><Icon name="x" size={14} /></button></div>
          <ItemDetail {review} item={review.current} />
        </aside>
      {/if}
    </div>
  {/if}
{/snippet}

<div class="screen" class:views={hasVisuals}>
  <ReviewHeader {review} onjson={() => (json = !json)} />
  {#if review.submitted}<SubmittedPanel {review} onjson={() => (json = true)} />{/if}
  {#if hasVisuals}
    <div class="vslot fill col">
      <Variants
        slot="roadmap-visuals"
        variants={{ band: { snippet: visualsBandFirst }, views: { snippet: visualsAsViews } }}
        default="band"
        descriptions={{
          band: "Graph and timeline in a collapsible band above the list; picking a node selects its item below",
          views: "List, Graph and Timeline as separate full-width views; picking a node opens the item in a side drawer",
        }}
      />
    </div>
  {:else}
    {@render layoutSlot()}
  {/if}
  {#if review.confirmSubmit}<SubmitSheet {review} />{/if}
</div>

<style>
  .screen { --bar-h: 56px; --pin-top: var(--bar-h); display: flex; flex-direction: column; }
  .pin { position: sticky; top: var(--pin-top); height: calc(100vh - var(--pin-top)); }
  .pin:not(.pinned) :global(.scroll), .pin:not(.pinned) > .detailpane, .pin:not(.pinned) > :global(.drawer), .pin:not(.pinned) > .canvasbody, .pin:not(.pinned) > .itemdrawer { overflow: hidden; }
  .vslot { display: contents; }
  .split { display: grid; grid-template-columns: 320px minmax(0, 1fr); border-top: 1px solid var(--dp-border); }
  .split.withjson { grid-template-columns: 320px minmax(0, 1fr) 420px; }
  .detailpane { overflow: auto; padding: 18px 24px 0; min-height: 0; }
  .stack { display: grid; grid-template-columns: minmax(0, 1fr); align-items: start; }
  .stack > :global(.drawer) { position: sticky; top: var(--pin-top); height: calc(100vh - var(--pin-top)); }
  .stack.withjson { grid-template-columns: minmax(0, 1fr) 420px; }
  .cards { padding: 8px 24px 40px; display: grid; gap: 12px; align-content: start; max-width: 940px; width: 100%; margin: 0 auto; }
  .ghead { display: flex; justify-content: space-between; align-items: baseline; margin-top: 12px; font-size: 13px; color: var(--dp-muted); }
  .card { scroll-margin-top: calc(var(--pin-top) + 12px); padding: 16px 18px 6px; border: 1px solid var(--dp-border); border-left: 3px solid var(--k); border-radius: 10px; background: var(--dp-card); cursor: default; }
  .card.sel { box-shadow: 0 0 0 2px var(--dp-accent-soft), var(--dp-shadow-sm); border-color: var(--dp-border-strong); border-left-color: var(--k); }
  .band { border-bottom: 1px solid var(--dp-border); background: var(--dp-surface); }
  .bandhead, .viewbar { display: flex; align-items: center; gap: 12px; padding: 6px 20px; }
  .viewbar { position: sticky; top: var(--bar-h); z-index: 12; height: 40px; border-bottom: 1px solid var(--dp-border); background: var(--dp-surface); }
  .screen.views :global(.viewbar ~ .vslot), .screen.views .viewbar ~ .canvas { --pin-top: calc(var(--bar-h) + 40px); }
  .bandbody { padding: 0 20px 14px; overflow-x: auto; }
  .seg { display: inline-flex; gap: 2px; padding: 2px; border-radius: 8px; background: var(--dp-sunken); }
  .seg button { display: inline-flex; align-items: center; gap: 6px; height: 26px; padding: 0 10px; border: 0; border-radius: 6px; background: transparent; color: var(--dp-muted); font-size: var(--dp-text-xs); cursor: pointer; }
  .seg button.on { background: var(--dp-card); color: var(--dp-strong); box-shadow: var(--dp-shadow-sm); }
  .canvas { display: grid; grid-template-columns: minmax(0, 1fr); }
  .canvas.drawer { grid-template-columns: minmax(0, 1fr) 520px; }
  .canvasbody { overflow: auto; padding: 16px 20px; }
  .itemdrawer { overflow: auto; padding: 8px 20px 0; border-left: 1px solid var(--dp-border); background: var(--dp-bg); box-shadow: -8px 0 24px -16px rgb(15 20 30 / .25); }
</style>
