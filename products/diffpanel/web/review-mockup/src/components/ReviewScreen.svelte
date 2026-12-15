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
  import ReportStrip from "./ReportStrip.svelte";
  import ReportDetail from "./ReportDetail.svelte";
  import ExportSheet from "./ExportSheet.svelte";
  import RenderScope from "./blocks/RenderScope.svelte";
  import Icon from "./Icon.svelte";
  import type { Link } from "../lib/schema";
  import { setRender } from "../lib/report";
  let { review, href, navigate }: { review: Review; href: (l: Link) => string; navigate: (l: Link) => void } = $props();

  // One renderer for reports, here live; ExportView uses the same blocks statically.
  // svelte-ignore state_referenced_locally
  setRender({
    mode: "app",
    review,
    href: (l) => href(l),
    go(link, e, from) {
      if (link.url && !link.to) return;
      e.preventDefault();
      review.cameFrom = from && from !== link.to ? from : null;
      navigate(link);
    },
    actions: "light",
  });
  let exportScope = $state<"report" | "bundle" | null>(null);
  const standalone = $derived(review.items.length === 1 && review.items[0]!.type === "report");

  let json = $state(false);
  let bandTab = $state<"graph" | "timeline">("graph");
  let bandOpen = $state(true);
  const hasVisuals = $derived(!!review.request.visuals?.length);
  const hasReports = $derived(review.reportItems.length > 0);

  // The whole page scrolls. The list and detail pin under the bar at full height,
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
    review.cameFrom = null;
    review.selected = id;
    await tick();
    pinToTop();
  }

  function onkey(e: KeyboardEvent) {
    const t = e.target as HTMLElement;
    if (t.closest("textarea, input, [contenteditable]") || e.metaKey || e.ctrlKey || e.altKey) return;
    const ids = review.items.map((i) => i.id);
    const at = ids.indexOf(review.selected);
    if (e.key === "j") review.selected = ids[Math.min(ids.length - 1, at + 1)]!;
    else if (e.key === "k") review.selected = ids[Math.max(0, at - 1)]!;
    else if (e.key === "a" && !review.submitted && !review.isReport(review.selected)) {
      review.decide(review.selected, review.current.recommended);
      const n = review.next();
      if (n) review.selected = n;
    } else return;
    e.preventDefault();
  }
</script>

<svelte:window onkeydown={onkey} />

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
        {#if bandTab === "graph"}<RoadmapGraph {review} onpick={pick} />{:else}<Timeline {review} onpick={pick} />{/if}
      </div>
    {/if}
  </section>
{/snippet}

<!-- Report reviews (Dx item 725, Dec 15): three Iterbar slots. Reviews with no report items render as approved. -->
{#snippet reportSplit(rich: boolean)}
  {#snippet decisionsFirst()}<ItemList {review} order="decisions-first" {rich} onpick={pick} />{/snippet}
  {#snippet reportsFirst()}<ItemList {review} order="reports-first" {rich} onpick={pick} />{/snippet}
  {#snippet besideSource()}<ItemList {review} order="beside-source" {rich} onpick={pick} />{/snippet}
  {#snippet lightActions()}{@render detail("light")}{/snippet}
  {#snippet readOnly()}{@render detail("read-only")}{/snippet}
  <div class="split pin" class:pinned class:withjson={json} bind:this={pinEl}>
    <div class="vslot">
      <Variants
        slot="report-order"
        variants={{ "decisions-first": { snippet: decisionsFirst }, "reports-first": { snippet: reportsFirst }, "beside-source": { snippet: besideSource } }}
        default="decisions-first"
        descriptions={{
          "decisions-first": "Needs your decision on top, then this week's reports",
          "reports-first": "Reports first as a Monday briefing, then the decisions",
          "beside-source": "Each report followed by the decisions it raised, indented under it",
        }}
      />
    </div>
    <div class="detailpane">
      <Variants
        slot="report-actions"
        variants={{ light: { snippet: lightActions }, "read-only": { snippet: readOnly } }}
        default="light"
        descriptions={{
          light: "Optional Acknowledge, and Ask for a decision on any attention line; both go back with the decisions",
          "read-only": "No buttons on reports: opening one marks it read, and that is all the agent gets",
        }}
      />
    </div>
    {#if json}<JsonDrawer {review} onclose={() => (json = false)} />{/if}
  </div>
{/snippet}
{#snippet detail(mode: "light" | "read-only")}
  <RenderScope actions={mode}>
    {#if review.current.type === "report"}
      <ReportDetail {review} item={review.current} onexport={(s) => (exportScope = s)} />
    {:else}
      <ItemDetail {review} item={review.current} />
    {/if}
  </RenderScope>
{/snippet}
{#snippet glanceCards()}
  <ReportStrip {review} onpick={pick} />
  {@render reportSplit(false)}
{/snippet}
{#snippet glanceRows()}{@render reportSplit(true)}{/snippet}

{#snippet standaloneView()}
  {#snippet sLight()}{@render detail("light")}{/snippet}
  {#snippet sRead()}{@render detail("read-only")}{/snippet}
  <div class="solo" class:withjson={json}>
    <div class="solobody">
      <Variants
        slot="report-actions"
        variants={{ light: { snippet: sLight }, "read-only": { snippet: sRead } }}
        default="light"
        descriptions={{
          light: "Optional Acknowledge, and Ask for a decision on any attention line; both go back with the decisions",
          "read-only": "No buttons on reports: opening one marks it read, and that is all the agent gets",
        }}
      />
    </div>
    {#if json}<JsonDrawer {review} onclose={() => (json = false)} />{/if}
  </div>
{/snippet}

<div class="screen">
  <ReviewHeader {review} onjson={() => (json = !json)} onexport={hasReports ? () => (exportScope = review.request.bundle ? "bundle" : "report") : undefined} />
  {#if review.submitted}<SubmittedPanel {review} onjson={() => (json = true)} />{/if}
  {#if hasVisuals}{@render visualBand()}{/if}
  {#if standalone}
    {@render standaloneView()}
  {:else if hasReports}
    <div class="vslot">
      <Variants
        slot="report-glance"
        variants={{ cards: { snippet: glanceCards }, rows: { snippet: glanceRows } }}
        default="cards"
        descriptions={{
          cards: "A strip of report cards above the list: headline number, change and what to look at, one card per routine",
          rows: "No strip: each report row in the list carries its two headline numbers and changes",
        }}
      />
    </div>
  {:else}
    <div class="split pin" class:pinned class:withjson={json} bind:this={pinEl}>
      <ItemList {review} />
      <div class="detailpane">
        <ItemDetail {review} item={review.current} />
      </div>
      {#if json}<JsonDrawer {review} onclose={() => (json = false)} />{/if}
    </div>
  {/if}
  {#if review.confirmSubmit}<SubmitSheet {review} />{/if}
  {#if exportScope}<ExportSheet {review} scope={exportScope} onscope={(s) => (exportScope = s)} onclose={() => (exportScope = null)} />{/if}
</div>

<style>
  .vslot { display: contents; }
  .solo { display: grid; grid-template-columns: minmax(0, 1fr); border-top: 1px solid var(--dp-border); }
  .solo.withjson { grid-template-columns: minmax(0, 1fr) 420px; }
  .solobody { padding: 18px 28px 0; max-width: 1080px; width: 100%; margin: 0 auto; }
  .screen { --bar-h: 56px; --pin-top: var(--bar-h); display: flex; flex-direction: column; }
  .pin { position: sticky; top: var(--pin-top); height: calc(100vh - var(--pin-top)); }
  .pin:not(.pinned) :global(.scroll), .pin:not(.pinned) > .detailpane, .pin:not(.pinned) > :global(.drawer) { overflow: hidden; }
  .split { display: grid; grid-template-columns: 320px minmax(0, 1fr); border-top: 1px solid var(--dp-border); }
  .split.withjson { grid-template-columns: 320px minmax(0, 1fr) 420px; }
  .detailpane { overflow: auto; padding: 18px 24px 0; min-height: 0; }
  .band { border-bottom: 1px solid var(--dp-border); background: var(--dp-surface); }
  .bandhead { display: flex; align-items: center; gap: 12px; padding: 6px 20px; }
  .bandbody { padding: 0 20px 14px; overflow-x: auto; }
  .seg { display: inline-flex; gap: 2px; padding: 2px; border-radius: 8px; background: var(--dp-sunken); }
  .seg button { display: inline-flex; align-items: center; gap: 6px; height: 26px; padding: 0 10px; border: 0; border-radius: 6px; background: transparent; color: var(--dp-muted); font-size: var(--dp-text-xs); cursor: pointer; }
  .seg button.on { background: var(--dp-card); color: var(--dp-strong); box-shadow: var(--dp-shadow-sm); }
</style>
